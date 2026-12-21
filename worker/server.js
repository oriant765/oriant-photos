import http from "node:http";
import crypto from "node:crypto";
import Busboy from "busboy";
import pg from "pg";
const { Pool } = pg;
import { S3Client, DeleteObjectCommand, GetObjectCommand } from "@aws-sdk/client-s3";
import { Upload } from "@aws-sdk/lib-storage";
import unzipper from "unzipper";
import exifr from "exifr";

const PORT=Number(process.env.PORT||3000);
const pool=new Pool({connectionString:process.env.DATABASE_URL,ssl:{rejectUnauthorized:false},max:4,idleTimeoutMillis:10000});
const s3Clients=new Map();
const allowedOrigins=(process.env.FRONTEND_ORIGIN||"").split(",").map(x=>x.trim()).filter(Boolean);
const json=(res,status,data)=>{res.writeHead(status,{"Content-Type":"application/json","Cache-Control":"no-store"});res.end(JSON.stringify(data));};
const safeName=(s)=>String(s||"file").normalize("NFKC").replace(/[^\p{L}\p{N}._-]+/gu,"_").slice(0,140)||"file";
const mediaMime=(name)=>{
 const ext=String(name).toLowerCase().split(".").pop();
 const map={jpg:"image/jpeg",jpeg:"image/jpeg",png:"image/png",gif:"image/gif",webp:"image/webp",heic:"image/heic",heif:"image/heif",avif:"image/avif",tif:"image/tiff",tiff:"image/tiff",bmp:"image/bmp",mp4:"video/mp4",m4v:"video/x-m4v",mov:"video/quicktime",mkv:"video/x-matroska",avi:"video/x-msvideo",webm:"video/webm","3gp":"video/3gpp"};
 return map[ext]||null;
};
function imageCaptureDate(meta,fallback){
 const raw=meta?.DateTimeOriginal||meta?.CreateDate||meta?.MediaCreateDate||meta?.ModifyDate;
 if(raw instanceof Date&&!Number.isNaN(raw.getTime()))return raw.toISOString();
 if(typeof raw==="string"){
  const m=raw.match(/(\\d{4})[:\\-](\\d{2})[:\\-](\\d{2})[ T](\\d{2}):(\\d{2}):(\\d{2})/);
  if(m)return new Date(Number(m[1]),Number(m[2])-1,Number(m[3]),Number(m[4]),Number(m[5]),Number(m[6])).toISOString();
  const d=new Date(raw);if(!Number.isNaN(d.getTime()))return d.toISOString();
 }
 const d=new Date(Number(fallback)||Date.now());
 return Number.isNaN(d.getTime())?new Date().toISOString():d.toISOString();
}
async function extractImageMetadata(chunks,fallback){
 if(!chunks.length)return {captureAt:imageCaptureDate({},fallback),width:null,height:null,cameraMake:null,cameraModel:null};
 try{
  const meta=await exifr.parse(Buffer.concat(chunks),{tiff:true,exif:true,xmp:true,iptc:false,icc:false})||{};
  return {
   captureAt:imageCaptureDate(meta,fallback),
   width:meta.ImageWidth||meta.ExifImageWidth||null,
   height:meta.ImageHeight||meta.ExifImageHeight||null,
   cameraMake:meta.Make||null,
   cameraModel:meta.Model||null
  };
 }catch(error){
  console.warn("EXIF parsing failed; using file date:",error?.message||error);
  return {captureAt:imageCaptureDate({},fallback),width:null,height:null,cameraMake:null,cameraModel:null};
 }
}
async function reserveMedia(user,fileName,mimeType,size,node,key,meta={}){
 const db=await pool.connect();
 try{
  await db.query("BEGIN");
  await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))",[user.id+":"+fileName.toLowerCase()]);
  const duplicate=await db.query("SELECT id FROM public.media_items WHERE owner_id=$1 AND lower(original_name)=lower($2) AND deleted_at IS NULL LIMIT 1",[user.id,fileName]);
  if(duplicate.rows[0]){await db.query("ROLLBACK");return null;}
  const mediaId=crypto.randomUUID();
  await db.query(`INSERT INTO public.media_items
   (id,owner_id,original_name,mime_type,media_type,file_size_bytes,storage_node_id,object_key,capture_at,width,height,duration_seconds,camera_make,camera_model,status)
   VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,'uploading')`,
   [mediaId,user.id,fileName,mimeType,mimeType.startsWith("image/")?"image":"video",size,node.id,key,meta.captureAt||null,meta.width||null,meta.height||null,meta.duration||null,meta.cameraMake||null,meta.cameraModel||null]);
  await db.query("COMMIT");
  return mediaId;
 }catch(error){await db.query("ROLLBACK").catch(()=>{});throw error;}
 finally{db.release();}
}
async function removeReserved(user,mediaId,node,key){
 try{const {client,bucket}=clientFor(node);await client.send(new DeleteObjectCommand({Bucket:bucket,Key:key})).catch(()=>{});}catch{}
 await pool.query("DELETE FROM public.media_items WHERE id=$1 AND owner_id=$2",[mediaId,user.id]).catch(()=>{});
}
async function processArchive(stream,user){
 const parser=stream.pipe(unzipper.Parse({forceStream:true}));
 const stats={uploaded:0,skipped:0,failed:0,ignored:0};
 let expanded=0,entries=0;
 for await (const entry of parser){
  if(entry.type!=="File"){entry.autodrain();continue;}
  entries++;
  const rawPath=String(entry.path||"");
  const base=rawPath.split("/").filter(Boolean).pop()||"";
  const fileName=safeName(base),mimeType=mediaMime(fileName),size=Number(entry.vars?.uncompressedSize||0);
  if(!mimeType||!size){entry.autodrain();stats.ignored++;continue;}
  if(entries>2000||size>5*1024**3||expanded+size>25*1024**3){entry.autodrain();stats.failed++;continue;}
  expanded+=size;
  let mediaId=null,node=null,key=null;
  try{
   node=await chooseNode();const {client,bucket}=clientFor(node);
   const id=crypto.randomUUID();key=user.id+"/"+new Date().getUTCFullYear()+"/"+id+"-"+fileName;
   const modified=entry.vars?.lastModifiedDate;
   const captureAt=modified instanceof Date&&!Number.isNaN(modified.getTime())?modified.toISOString():null;
   mediaId=await reserveMedia(user,fileName,mimeType,size,node,key,{captureAt});
   if(!mediaId){entry.autodrain();stats.skipped++;continue;}
   const exifChunks=[];let exifBytes=0;
   if(mimeType.startsWith("image/"))entry.on("data",chunk=>{
    if(exifBytes>=32*1024*1024)return;
    const part=chunk.subarray(0,Math.min(chunk.length,32*1024*1024-exifBytes));
    if(part.length){exifChunks.push(Buffer.from(part));exifBytes+=part.length;}
   });
   const up=new Upload({client,params:{Bucket:bucket,Key:key,Body:entry,ContentType:mimeType},queueSize:3,partSize:16*1024*1024,leavePartsOnError:false});
   await up.done();
   const imageMeta=mimeType.startsWith("image/")?await extractImageMetadata(exifChunks,captureAt?new Date(captureAt).getTime():null):null;
   await pool.query(`UPDATE public.media_items SET capture_at=COALESCE($1,capture_at),
    width=COALESCE($2,width),height=COALESCE($3,height),camera_make=COALESCE($4,camera_make),
    camera_model=COALESCE($5,camera_model),status='ready',updated_at=now()
    WHERE id=$6 AND owner_id=$7`,
    [imageMeta?.captureAt||null,imageMeta?.width||null,imageMeta?.height||null,imageMeta?.cameraMake||null,imageMeta?.cameraModel||null,mediaId,user.id]);
   stats.uploaded++;
  }catch(error){
   entry.autodrain();
   if(mediaId&&node&&key)await removeReserved(user,mediaId,node,key);
   stats.failed++;console.error("Archive entry failed:",fileName,error?.message||error);
  }
 }
 return stats;
}
async function ensureArchiveJobsTable(){
 await pool.query(`CREATE TABLE IF NOT EXISTS public.archive_jobs (
  id uuid PRIMARY KEY,
  owner_id uuid NOT NULL,
  storage_node_id uuid NOT NULL,
  object_key text NOT NULL,
  original_name text NOT NULL,
  status text NOT NULL DEFAULT 'queued',
  result jsonb,
  error text,
  attempts integer NOT NULL DEFAULT 0,
  locked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz
 )`);
 await pool.query("CREATE INDEX IF NOT EXISTS archive_jobs_queue_idx ON public.archive_jobs(status,created_at)");
}
async function handleArchive(req,res,user){
 const busboy=Busboy({headers:req.headers,limits:{files:1,fileSize:5*1024**3,fields:5}});
 let uploadPromise=null,uploadError=null,result=null;
 busboy.on("file",(fieldName,stream,info)=>{
  if(fieldName!=="file"){stream.resume();return;}
  stream.on("limit",()=>{uploadError=Object.assign(new Error("ZIP-архив превышает лимит 5 ГБ."),{status:413});});
  uploadPromise=(async()=>{
   if(!String(info.filename||"").toLowerCase().endsWith(".zip")){stream.resume();throw Object.assign(new Error("Поддерживаются только ZIP-архивы."),{status:400});}
   await ensureArchiveJobsTable();
   const node=await chooseNode(),{client,bucket}=clientFor(node),jobId=crypto.randomUUID();
   const key="archive-jobs/"+user.id+"/"+jobId+".zip";
   const up=new Upload({client,params:{Bucket:bucket,Key:key,Body:stream,ContentType:"application/zip"},queueSize:3,partSize:16*1024*1024,leavePartsOnError:false});
   await up.done();
   if(stream.truncated){await client.send(new DeleteObjectCommand({Bucket:bucket,Key:key})).catch(()=>{});throw Object.assign(new Error("ZIP-архив превышает лимит 5 ГБ."),{status:413});}
   try{
    await pool.query("INSERT INTO public.archive_jobs(id,owner_id,storage_node_id,object_key,original_name,status) VALUES($1,$2,$3,$4,$5,'queued')",[jobId,user.id,node.id,key,safeName(info.filename)]);
   }catch(error){await client.send(new DeleteObjectCommand({Bucket:bucket,Key:key})).catch(()=>{});throw error;}
   result={jobId,status:"queued",fileName:safeName(info.filename)};
  })().catch(error=>{uploadError=error;});
 });
 busboy.on("error",error=>{uploadError=error;});
 busboy.on("close",async()=>{
  if(uploadPromise)await uploadPromise;
  if(uploadError)return json(res,uploadError.status||400,{error:uploadError.message||"Не удалось принять ZIP-архив."});
  if(!result)return json(res,400,{error:"ZIP-архив не получен."});
  return json(res,202,result);
 });
 req.pipe(busboy);
}
async function getArchiveJob(req,res,user,url){
 const id=String(url.searchParams.get("id")||"");
 if(!/^[0-9a-f-]{36}$/i.test(id))return json(res,400,{error:"Invalid job id"});
 await ensureArchiveJobsTable();
 const r=await pool.query("SELECT id,original_name,status,result,error,created_at,completed_at FROM public.archive_jobs WHERE id=$1 AND owner_id=$2",[id,user.id]);
 if(!r.rows[0])return json(res,404,{error:"Archive job not found"});
 return json(res,200,r.rows[0]);
}
async function claimArchiveJob(){
 const db=await pool.connect();
 try{
  await db.query("BEGIN");
  const picked=await db.query(`SELECT id FROM public.archive_jobs
   WHERE status='queued' OR (status='processing' AND locked_at < now()-interval '30 minutes')
   ORDER BY created_at ASC FOR UPDATE SKIP LOCKED LIMIT 1`);
  if(!picked.rows[0]){await db.query("COMMIT");return null;}
  const updated=await db.query(`UPDATE public.archive_jobs SET status='processing',locked_at=now(),attempts=attempts+1,updated_at=now(),error=NULL
   WHERE id=$1 RETURNING *`,[picked.rows[0].id]);
  await db.query("COMMIT");return updated.rows[0];
 }catch(error){await db.query("ROLLBACK").catch(()=>{});throw error;}
 finally{db.release();}
}
async function processArchiveJob(job){
 const nodeResult=await pool.query("SELECT id,name,namespace,bucket_name FROM public.storage_nodes WHERE id=$1 AND enabled=true",[job.storage_node_id]);
 const node=nodeResult.rows[0];if(!node)throw new Error("Archive storage bucket is no longer available");
 const {client,bucket}=clientFor(node);
 try{
  const object=await client.send(new GetObjectCommand({Bucket:bucket,Key:job.object_key}));
  if(!object.Body)throw new Error("Archive object is empty");
  const stats=await processArchive(object.Body,{id:job.owner_id,email:"Oriant"});
  await pool.query("UPDATE public.archive_jobs SET status='completed',result=$1::jsonb,completed_at=now(),locked_at=NULL,updated_at=now() WHERE id=$2",[JSON.stringify(stats),job.id]);
 }finally{
  await client.send(new DeleteObjectCommand({Bucket:bucket,Key:job.object_key})).catch(()=>{});
 }
}
async function runArchiveWorker(){
 await ensureArchiveJobsTable();
 console.log("Oriant Photos archive worker started");
 for(;;){
  try{
   const job=await claimArchiveJob();
   if(!job){await new Promise(resolve=>setTimeout(resolve,2500));continue;}
   console.log("Processing archive job",job.id,job.original_name);
   try{await processArchiveJob(job);}
   catch(error){
    console.error("Archive job failed",job.id,error?.stack||error);
    await pool.query("UPDATE public.archive_jobs SET status='failed',error=$1,completed_at=now(),locked_at=NULL,updated_at=now() WHERE id=$2",[String(error?.message||"Archive processing failed").slice(0,1000),job.id]).catch(()=>{});
   }
  }catch(error){console.error("Archive worker loop error",error?.stack||error);await new Promise(resolve=>setTimeout(resolve,5000));}
 }
}



function cors(req,res){
  const origin=req.headers.origin||"";
  if(allowedOrigins.includes(origin)){res.setHeader("Access-Control-Allow-Origin",origin);res.setHeader("Vary","Origin");}
  res.setHeader("Access-Control-Allow-Methods","GET,POST,OPTIONS");
  res.setHeader("Access-Control-Allow-Headers","Authorization,Content-Type");
}
function auth(req){
 const secret=process.env.ORIANT_PHOTOS_PASSWORD,token=String(req.headers.authorization||"").replace(/^Bearer\s+/i,"");
 if(!secret||!token)return null;
 const p=token.split(".");if(p.length!==3||p[0]!=="v1")return null;
 try{
  const input=p[0]+"."+p[1],expected=crypto.createHmac("sha256",secret).update(input).digest(),given=Buffer.from(p[2],"base64url");
  if(given.length!==expected.length||!crypto.timingSafeEqual(given,expected))return null;
  const data=JSON.parse(Buffer.from(p[1],"base64url").toString("utf8"));
  if(data.sub!=="00000000-0000-4000-8000-000000000001"||!Number.isFinite(data.exp)||data.exp<=Math.floor(Date.now()/1000))return null;
  return {id:data.sub,email:"Oriant"};
 }catch{return null;}
}
async function chooseNode(){
  const r=await pool.query(`SELECT n.id,n.name,n.namespace,n.bucket_name,
    COALESCE(SUM(m.file_size_bytes),0)::bigint AS used_bytes
    FROM public.storage_nodes n
    LEFT JOIN public.media_items m ON m.storage_node_id=n.id AND m.deleted_at IS NULL
    WHERE n.enabled=true GROUP BY n.id ORDER BY used_bytes ASC,n.priority ASC LIMIT 1`);
  if(!r.rows[0])throw new Error("No enabled storage buckets");
  return r.rows[0];
}
function clientFor(node){
  const suffix=node.name==="Photos 001"?"001":"002";
  const accessKeyId=process.env["HF_S3_ACCESS_KEY_"+suffix];
  const secretAccessKey=process.env["HF_S3_SECRET_KEY_"+suffix];
  if(!accessKeyId||!secretAccessKey)throw new Error("Missing Hugging Face S3 credentials for "+node.name);
  const key=suffix+":"+accessKeyId;
  if(!s3Clients.has(key))s3Clients.set(key,new S3Client({
    region:"us-east-1",endpoint:"https://"+String(node.namespace).toLowerCase()+".s3.hf.co",
    forcePathStyle:true,credentials:{accessKeyId,secretAccessKey},
    requestChecksumCalculation:"WHEN_REQUIRED",responseChecksumValidation:"WHEN_REQUIRED"
  }));
  return {client:s3Clients.get(key),bucket:node.bucket_name};
}
async function handleUpload(req,res,user,purpose){
  const busboy=Busboy({headers:req.headers,limits:{files:1,fileSize:5*1024**3,fields:20}});
  const fields={};let uploadPromise=null;let uploadError=null;let result=null;
  busboy.on("field",(name,value)=>{fields[name]=value;});
  busboy.on("file",(fieldName,stream,info)=>{
    if(fieldName!=="file"){stream.resume();return;}
    uploadPromise=(async()=>{
      const mimeType=info.mimeType||fields.mime_type||"application/octet-stream";
      const exifChunks=[];let exifBytes=0;
      if(mimeType.startsWith("image/"))stream.on("data",chunk=>{
        if(exifBytes>=32*1024*1024)return;
        const part=chunk.subarray(0,Math.min(chunk.length,32*1024*1024-exifBytes));
        if(part.length){exifChunks.push(Buffer.from(part));exifBytes+=part.length;}
      });
      const fileName=safeName(fields.file_name||info.filename);
      const sizeHeader=Number(fields.size||0);
      if(purpose==="thumbnail"){
        const mediaId=String(fields.media_id||"");
        const found=await pool.query("SELECT id,storage_node_id FROM public.media_items WHERE id=$1 AND owner_id=$2 AND deleted_at IS NULL",[mediaId,user.id]);
        if(!found.rows[0])throw new Error("Media item not found");
        const n=await pool.query("SELECT id,name,namespace,bucket_name FROM public.storage_nodes WHERE id=$1 AND enabled=true",[found.rows[0].storage_node_id]);
        const node=n.rows[0];if(!node)throw new Error("Storage node not found");
        const {client,bucket}=clientFor(node);
        const key="thumbnails/"+user.id+"/"+mediaId+".jpg";
        const up=new Upload({client,params:{Bucket:bucket,Key:key,Body:stream,ContentType:"image/jpeg"},queueSize:2,partSize:8*1024*1024,leavePartsOnError:false});
        await up.done();
        await pool.query("UPDATE public.media_items SET thumbnail_key=$1,updated_at=now() WHERE id=$2 AND owner_id=$3",[key,mediaId,user.id]);
        result={ok:true,mediaId,purpose:"thumbnail"};
        return;
      }
      if(!mimeType.startsWith("image/")&&!mimeType.startsWith("video/"))throw new Error("Unsupported media type");
      if(!sizeHeader||sizeHeader>5*1024**3)throw new Error("File size must be between 1 byte and 5 GB");
      const node=await chooseNode();const {client,bucket}=clientFor(node);
      let mediaId=crypto.randomUUID();
      const captureAt=fields.capture_at?new Date(fields.capture_at):null;
      const validCapture=captureAt&&!Number.isNaN(captureAt.getTime())?captureAt.toISOString():null;
      const key=user.id+"/"+new Date().getUTCFullYear()+"/"+mediaId+"-"+fileName;
      const reserved=await reserveMedia(user,fileName,mimeType,sizeHeader,node,key,{captureAt:validCapture,width:fields.width,height:fields.height,duration:fields.duration,cameraMake:fields.camera_make,cameraModel:fields.camera_model});
      if(!reserved){stream.resume();throw Object.assign(new Error("Файл с таким названием уже есть в архиве: "+fileName),{status:409});}
      mediaId=reserved;
      try{
        const up=new Upload({client,params:{Bucket:bucket,Key:key,Body:stream,ContentType:mimeType},queueSize:3,partSize:16*1024*1024,leavePartsOnError:false});
        await up.done();
        const imageMeta=mimeType.startsWith("image/")?await extractImageMetadata(exifChunks,fields.last_modified):null;
        await pool.query(`UPDATE public.media_items SET
          capture_at=COALESCE($1,capture_at),width=COALESCE($2,width),height=COALESCE($3,height),
          camera_make=COALESCE($4,camera_make),camera_model=COALESCE($5,camera_model),
          status='ready',updated_at=now()
          WHERE id=$6 AND owner_id=$7`,
          [imageMeta?.captureAt||null,imageMeta?.width||null,imageMeta?.height||null,imageMeta?.cameraMake||null,imageMeta?.cameraModel||null,mediaId,user.id]);
        result={ok:true,mediaId,storage:node.name,metadataProcessed:!!imageMeta};
      }catch(error){
        await client.send(new DeleteObjectCommand({Bucket:bucket,Key:key})).catch(()=>{});
        await pool.query("DELETE FROM public.media_items WHERE id=$1 AND owner_id=$2",[mediaId,user.id]);
        throw error;
      }
    })().catch(error=>{uploadError=error;});
  });
  busboy.on("error",error=>{uploadError=error;});
  busboy.on("close",async()=>{
    try{
      if(uploadPromise)await uploadPromise;
      if(uploadError)return json(res,uploadError.status||400,{error:uploadError.message||"Upload failed"});
      if(!result)return json(res,400,{error:"No file was received"});
      return json(res,200,result);
    }catch(error){return json(res,500,{error:"Upload processing failed"});}
  });
  req.pipe(busboy);
}

const server=http.createServer(async(req,res)=>{
  cors(req,res);
  if(req.method==="OPTIONS"){res.writeHead(204);return res.end();}
  const url=new URL(req.url,"http://localhost");
  if(req.method==="GET"&&url.pathname==="/health")return json(res,200,{
    ok:true,databaseConfigured:!!process.env.DATABASE_URL,
    authConfigured:!!process.env.ORIANT_PHOTOS_PASSWORD,
    storage001Configured:!!(process.env.HF_S3_ACCESS_KEY_001&&process.env.HF_S3_SECRET_KEY_001),
    storage002Configured:!!(process.env.HF_S3_ACCESS_KEY_002&&process.env.HF_S3_SECRET_KEY_002)
  });
  if(req.method==="GET"&&url.pathname==="/archive-job"){try{const user=await auth(req);if(!user)return json(res,401,{error:"Sign in required"});return await getArchiveJob(req,res,user,url);}catch(error){console.error(error);return json(res,500,{error:"Could not read archive status"});}}
  if(req.method!=="POST"||(url.pathname!=="/upload"&&url.pathname!=="/thumbnail"&&url.pathname!=="/upload-archive"))return json(res,404,{error:"Not found"});
  try{
    const user=await auth(req);if(!user)return json(res,401,{error:"Sign in required"});
    if(url.pathname==="/upload-archive")return handleArchive(req,res,user);
    return handleUpload(req,res,user,url.pathname==="/thumbnail"?"thumbnail":"original");
  }catch(error){console.error(error);return json(res,500,{error:error.message||"Internal error"});}
});
if(process.env.ARCHIVE_WORKER_MODE==="true"){runArchiveWorker().catch(error=>{console.error(error);process.exit(1);});}
else server.listen(PORT,"0.0.0.0",()=>console.log("Oriant Photos worker listening on "+PORT));
