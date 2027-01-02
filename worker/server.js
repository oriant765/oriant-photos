import http from "node:http";
import crypto from "node:crypto";
import Busboy from "busboy";
import pg from "pg";
const { Pool } = pg;
import { S3Client, DeleteObjectCommand, GetObjectCommand, CreateMultipartUploadCommand, UploadPartCommand, CompleteMultipartUploadCommand, AbortMultipartUploadCommand, HeadObjectCommand } from "@aws-sdk/client-s3";
import { Upload } from "@aws-sdk/lib-storage";
import unzipper from "unzipper";
import loginApi from "./api/login.js";
import healthApi from "./api/health.js";
import mediaApi from "./api/media.js";
import previewStreamApi from "./api/preview-stream.js";
import publicDownloadApi from "./api/public-download.js";
import publicFolderApi from "./api/public-folder.js";
import publicOpenApi from "./api/public-open.js";

const PORT=Number(process.env.PORT||3000);
const pool=new Pool({connectionString:process.env.DATABASE_URL,ssl:{rejectUnauthorized:false},max:4,idleTimeoutMillis:10000});
const s3Clients=new Map();
const allowedOrigins=[...new Set([...(process.env.FRONTEND_ORIGIN||"").split(",").map(x=>x.trim()).filter(Boolean),"https://localhost","http://localhost","capacitor://localhost"])];
const json=(res,status,data)=>{res.writeHead(status,{"Content-Type":"application/json","Cache-Control":"no-store"});res.end(JSON.stringify(data));};
const safeName=(s)=>String(s||"file").normalize("NFKC").replace(/[^\p{L}\p{N}._-]+/gu,"_").slice(0,140)||"file";
const mediaMime=(name)=>{
 const ext=String(name).toLowerCase().split(".").pop();
 const map={jpg:"image/jpeg",jpeg:"image/jpeg",png:"image/png",gif:"image/gif",webp:"image/webp",heic:"image/heic",heif:"image/heif",avif:"image/avif",tif:"image/tiff",tiff:"image/tiff",bmp:"image/bmp",mp4:"video/mp4",m4v:"video/x-m4v",mov:"video/quicktime",mkv:"video/x-matroska",avi:"video/x-msvideo",webm:"video/webm","3gp":"video/3gpp"};
 return map[ext]||null;
};
async function ensureMetadataJobsTable(){
 await pool.query(`CREATE TABLE IF NOT EXISTS public.metadata_jobs (
  id uuid PRIMARY KEY,
  owner_id uuid NOT NULL,
  media_id uuid NOT NULL UNIQUE,
  storage_node_id uuid NOT NULL,
  object_key text NOT NULL,
  fallback_at timestamptz,
  status text NOT NULL DEFAULT 'pending',
  attempts integer NOT NULL DEFAULT 0,
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
 )`);
 await pool.query("CREATE INDEX IF NOT EXISTS metadata_jobs_pending_idx ON public.metadata_jobs(status,created_at)");
 await pool.query("CREATE UNIQUE INDEX IF NOT EXISTS metadata_jobs_media_id_uidx ON public.metadata_jobs(media_id)");
}
async function enqueueMetadataJob(ownerId,mediaId,node,key,fallbackAt){
 await pool.query("INSERT INTO public.metadata_jobs(id,owner_id,media_id,storage_node_id,object_key,fallback_at) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(media_id) DO NOTHING",
 [crypto.randomUUID(),ownerId,mediaId,node.id,key,fallbackAt||null]);
}
async function reserveMedia(user,fileName,mimeType,size,meta={}){
 const db=await pool.connect();
 try{
  await db.query("BEGIN");
  // Keep the lock only while selecting a bucket and inserting its reservation.
  await db.query("SELECT pg_advisory_xact_lock(741963852)");
  const duplicate=mimeType.startsWith("image/")||mimeType.startsWith("video/")
   ?await db.query("SELECT id FROM public.media_items WHERE owner_id=$1 AND lower(original_name)=lower($2) AND deleted_at IS NULL AND status='ready' LIMIT 1",[user.id,fileName])
   :{rows:[]};
  if(duplicate.rows[0]){await db.query("ROLLBACK");return null;}
  const selected=await db.query(`SELECT n.id,n.name,n.namespace,n.bucket_name,
    ((COALESCE(SUM(m.file_size_bytes),0)+COALESCE(SUM(m.preview_size_bytes),0))::numeric /
      (100::numeric * 1024 * 1024 * 1024)) AS fill_ratio
    FROM public.storage_nodes n
    LEFT JOIN public.media_items m ON m.storage_node_id=n.id AND m.deleted_at IS NULL
    WHERE n.enabled=true GROUP BY n.id ORDER BY fill_ratio ASC,n.priority ASC LIMIT 1`);
  const node=selected.rows[0];
  if(!node)throw new Error("No enabled storage buckets");
  const mediaId=crypto.randomUUID();
  const key=user.id+"/"+new Date().getUTCFullYear()+"/"+mediaId+"-"+fileName;
  await db.query(`INSERT INTO public.media_items
   (id,owner_id,original_name,mime_type,media_type,file_size_bytes,storage_node_id,object_key,capture_at,width,height,duration_seconds,camera_make,camera_model,status)
   VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,'uploading')`,
   [mediaId,user.id,fileName,mimeType,meta.mediaType||(mimeType.startsWith("image/")?"image":mimeType.startsWith("video/")?"video":"other"),size,node.id,key,meta.captureAt||null,meta.width||null,meta.height||null,meta.duration||null,meta.cameraMake||null,meta.cameraModel||null]);
  await db.query("COMMIT");
  return {mediaId,node,key};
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
 let expanded=0;
 for await (const entry of parser){
  if(entry.type!=="File"){entry.autodrain();continue;}
  const rawPath=String(entry.path||"");
  const base=rawPath.split("/").filter(Boolean).pop()||"";
  const fileName=safeName(base),mimeType=mediaMime(fileName),size=Number(entry.vars?.uncompressedSize||0);
  if(!mimeType||!size){entry.autodrain();stats.ignored++;continue;}
  
  expanded+=size;
  let mediaId=null,node=null,key=null;
  try{
   const modified=entry.vars?.lastModifiedDate;
   const captureAt=modified instanceof Date&&!Number.isNaN(modified.getTime())?modified.toISOString():null;
   const reservation=await reserveMedia(user,fileName,mimeType,size,{captureAt});
   if(!reservation){entry.autodrain();stats.skipped++;continue;}
   ({mediaId,node,key}=reservation);
   const {client,bucket}=clientFor(node);
   const up=new Upload({client,params:{Bucket:bucket,Key:key,Body:entry,ContentType:mimeType},queueSize:3,partSize:16*1024*1024,leavePartsOnError:false});
   await up.done();
   if(mimeType.startsWith("image/"))await enqueueMetadataJob(user.id,mediaId,node,key,captureAt);
   if(mimeType.startsWith("video/"))await enqueueVideoThumbnailJob(user.id,mediaId,node,key,null,null,null);
   await pool.query("UPDATE public.media_items SET status='ready',updated_at=now() WHERE id=$1 AND owner_id=$2",[mediaId,user.id]);
   stats.uploaded++;
  }catch(error){
   entry.autodrain();
   if(mediaId&&node&&key)await removeReserved(user,mediaId,node,key);
   stats.failed++;console.error("Archive entry failed:",fileName,error?.message||error);
  }
 }
 return stats;
}

async function cleanupExpiredUploadSessions(){
 await ensureMediaUploadTables();
 await ensureArchiveJobsTable();
 const media=await pool.query("SELECT * FROM public.media_upload_sessions WHERE created_at < now()-interval '24 hours' ORDER BY created_at ASC LIMIT 100");
 for(const session of media.rows){
  const nodeResult=await pool.query("SELECT id,name,namespace,bucket_name FROM public.storage_nodes WHERE id=$1",[session.storage_node_id]);
  const node=nodeResult.rows[0];
  if(node){
   const {client,bucket}=clientFor(node);
   await client.send(new AbortMultipartUploadCommand({Bucket:bucket,Key:session.object_key,UploadId:session.s3_upload_id})).catch(error=>console.error("Expired media multipart abort failed:",error?.message||error));
   await client.send(new DeleteObjectCommand({Bucket:bucket,Key:session.object_key})).catch(()=>{});
  }
  await pool.query("DELETE FROM public.media_items WHERE id=$1 AND owner_id=$2 AND status='uploading'",[session.media_id,session.owner_id]).catch(()=>{});
  await pool.query("DELETE FROM public.media_upload_sessions WHERE id=$1",[session.id]).catch(()=>{});
 }
 // Remove abandoned reservations created just before a worker crash, when no multipart session was persisted.
 const orphaned=await pool.query(`SELECT m.id,m.owner_id,m.storage_node_id,m.object_key
  FROM public.media_items m
  WHERE m.status='uploading' AND m.created_at < now()-interval '1 hour'
   AND NOT EXISTS (SELECT 1 FROM public.media_upload_sessions s WHERE s.media_id=m.id)
  ORDER BY m.created_at ASC LIMIT 100`);
 for(const item of orphaned.rows){
  const nodeResult=await pool.query("SELECT id,name,namespace,bucket_name FROM public.storage_nodes WHERE id=$1",[item.storage_node_id]);
  const node=nodeResult.rows[0];
  if(node){const {client,bucket}=clientFor(node);await client.send(new DeleteObjectCommand({Bucket:bucket,Key:item.object_key})).catch(error=>console.error("Orphan upload object cleanup failed:",error?.message||error));}
  await pool.query("DELETE FROM public.media_items WHERE id=$1 AND owner_id=$2 AND status='uploading'",[item.id,item.owner_id]).catch(()=>{});
 }
 const archives=await pool.query("SELECT * FROM public.archive_upload_sessions WHERE created_at < now()-interval '30 minutes' ORDER BY created_at ASC LIMIT 100");
 for(const session of archives.rows){
  const nodeResult=await pool.query("SELECT id,name,namespace,bucket_name FROM public.storage_nodes WHERE id=$1",[session.storage_node_id]);
  const node=nodeResult.rows[0];
  if(node){
   const {client,bucket}=clientFor(node);
   await client.send(new AbortMultipartUploadCommand({Bucket:bucket,Key:session.object_key,UploadId:session.s3_upload_id})).catch(error=>console.error("Expired archive multipart abort failed:",error?.message||error));
   await client.send(new DeleteObjectCommand({Bucket:bucket,Key:session.object_key})).catch(()=>{});
  }
  await pool.query("DELETE FROM public.archive_upload_sessions WHERE id=$1",[session.id]).catch(()=>{});
 }
}

let mediaUploadTablesPromise=null;
async function ensureMediaUploadTables(){
 if(!mediaUploadTablesPromise){
  mediaUploadTablesPromise=(async()=>{
   await pool.query(`CREATE TABLE IF NOT EXISTS public.media_upload_sessions (
    id uuid PRIMARY KEY, media_id uuid NOT NULL UNIQUE, owner_id uuid NOT NULL,
    storage_node_id uuid NOT NULL, object_key text NOT NULL, original_name text NOT NULL,
    file_size_bytes bigint NOT NULL, s3_upload_id text NOT NULL, created_at timestamptz NOT NULL DEFAULT now()
   )`);
   await pool.query(`CREATE TABLE IF NOT EXISTS public.media_upload_parts (
    upload_session_id uuid NOT NULL REFERENCES public.media_upload_sessions(id) ON DELETE CASCADE,
    part_number integer NOT NULL, etag text NOT NULL, size_bytes bigint NOT NULL,
    updated_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(upload_session_id,part_number)
   )`);
  })();
 }
 try{await mediaUploadTablesPromise;}catch(error){mediaUploadTablesPromise=null;throw error;}
}
async function initMediaUpload(req,res,user){
 await ensureMediaUploadTables();
 const body=await readJsonBody(req),fileName=safeName(body.fileName),size=Number(body.size),mimeType=String(body.mimeType||"application/octet-stream");
 if(!Number.isSafeInteger(size)||size<1)return json(res,400,{error:"Некорректный размер файла."});

 const requestedUploadId=String(body.uploadId||"");
 const uploadId=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(requestedUploadId)?requestedUploadId:crypto.randomUUID();
 const existing=await pool.query("SELECT media_id,file_size_bytes,original_name FROM public.media_upload_sessions WHERE id=$1 AND owner_id=$2",[uploadId,user.id]);
 if(existing.rows[0]){
  const session=existing.rows[0];
  if(Number(session.file_size_bytes)!==size||session.original_name!==fileName)return json(res,409,{error:"Идентификатор загрузки уже используется другим файлом."});
  return json(res,200,{uploadId,mediaId:session.media_id,partSize:20*1024*1024,resumed:true});
 }
 const captureAt=body.captureAt?new Date(body.captureAt):null;
 const validCapture=captureAt&&!Number.isNaN(captureAt.getTime())?captureAt.toISOString():null;
 const reservation=await reserveMedia(user,fileName,mimeType,size,{captureAt:validCapture,width:body.width,height:body.height,duration:body.duration,cameraMake:body.cameraMake,cameraModel:body.cameraModel,mediaType:body.purpose==="drive"?"other":undefined});
 if(!reservation)return json(res,409,{code:"DUPLICATE_FILE",duplicate:true,error:"Файл с таким названием уже есть в архиве: "+fileName});
 const {mediaId:reserved,node,key}=reservation;
 const {client,bucket}=clientFor(node);
 let created;
 try{
  created=await client.send(new CreateMultipartUploadCommand({Bucket:bucket,Key:key,ContentType:mimeType}));
  if(!created.UploadId)throw new Error("Storage did not create a multipart upload");
  await pool.query("INSERT INTO public.media_upload_sessions(id,media_id,owner_id,storage_node_id,object_key,original_name,file_size_bytes,s3_upload_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8)",
   [uploadId,reserved,user.id,node.id,key,fileName,size,created.UploadId]);
 }catch(error){
  if(created?.UploadId)await client.send(new AbortMultipartUploadCommand({Bucket:bucket,Key:key,UploadId:created.UploadId})).catch(()=>{});
  await removeReserved(user,reserved,node,key);throw error;
 }
 return json(res,200,{uploadId,mediaId:reserved,partSize:20*1024*1024});
}
async function uploadMediaPart(req,res,user,url){
 const id=String(url.searchParams.get("id")||""),partNumber=Number(url.searchParams.get("partNumber"));
 if(!/^[0-9a-f-]{36}$/i.test(id)||!Number.isInteger(partNumber)||partNumber<1||partNumber>10000)return json(res,400,{error:"Invalid upload or part number"});
 const found=await pool.query("SELECT * FROM public.media_upload_sessions WHERE id=$1 AND owner_id=$2",[id,user.id]),session=found.rows[0];
 if(!session)return json(res,404,{error:"Upload session not found"});
 const size=Number(req.headers["content-length"]||0);
 if(!Number.isSafeInteger(size)||size<1||size>32*1024*1024)return json(res,413,{error:"Upload part must be no larger than 32 MB"});
 const nodeResult=await pool.query("SELECT id,name,namespace,bucket_name FROM public.storage_nodes WHERE id=$1 AND enabled=true",[session.storage_node_id]),node=nodeResult.rows[0];
 if(!node)throw new Error("Storage bucket is unavailable");
 const {client,bucket}=clientFor(node);
 const result=await client.send(new UploadPartCommand({Bucket:bucket,Key:session.object_key,UploadId:session.s3_upload_id,PartNumber:partNumber,Body:req,ContentLength:size}));
 if(!result.ETag)throw new Error("Storage did not return an ETag for the uploaded part");
 await pool.query(`INSERT INTO public.media_upload_parts(upload_session_id,part_number,etag,size_bytes)
  VALUES($1,$2,$3,$4) ON CONFLICT(upload_session_id,part_number)
  DO UPDATE SET etag=EXCLUDED.etag,size_bytes=EXCLUDED.size_bytes,updated_at=now()`,[id,partNumber,result.ETag,size]);
 return json(res,200,{ok:true,partNumber});
}
async function ensureVideoThumbnailJobsTable(){
 await pool.query(`CREATE TABLE IF NOT EXISTS public.video_thumbnail_jobs (
  id uuid PRIMARY KEY, owner_id uuid NOT NULL, media_id uuid NOT NULL UNIQUE,
  storage_node_id uuid NOT NULL, object_key text NOT NULL, duration_seconds double precision,
  status text NOT NULL DEFAULT 'pending', attempts integer NOT NULL DEFAULT 0,
  locked_at timestamptz, last_error text, created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
 )`);
 await pool.query("CREATE INDEX IF NOT EXISTS video_thumbnail_jobs_queue_idx ON public.video_thumbnail_jobs(status,created_at)");
}
async function enqueueVideoThumbnailJob(ownerId,mediaId,node,key,width,height,duration){
 await ensureVideoThumbnailJobsTable();
 await pool.query("INSERT INTO public.video_thumbnail_jobs(id,owner_id,media_id,storage_node_id,object_key,duration_seconds) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(media_id) DO NOTHING",
 [crypto.randomUUID(),ownerId,mediaId,node.id,key,Number(duration)||null]);
}
async function ensureMediaCompletionJobsTable(){
 await pool.query(`CREATE TABLE IF NOT EXISTS public.media_upload_completion_jobs (
  id uuid PRIMARY KEY, upload_session_id uuid NOT NULL UNIQUE, owner_id uuid NOT NULL,
  media_id uuid NOT NULL, status text NOT NULL DEFAULT 'queued', error text,
  attempts integer NOT NULL DEFAULT 0, locked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz
 )`);
 await pool.query("CREATE INDEX IF NOT EXISTS media_upload_completion_queue_idx ON public.media_upload_completion_jobs(status,created_at)");
}
async function enqueueMediaCompletionJob(session,user){
 await ensureMediaCompletionJobsTable();
 const id=crypto.randomUUID();
 const r=await pool.query(`INSERT INTO public.media_upload_completion_jobs(id,upload_session_id,owner_id,media_id,status)
  VALUES($1,$2,$3,$4,'queued') ON CONFLICT(upload_session_id) DO UPDATE SET updated_at=now()
  RETURNING id,status`,[id,session.id,user.id,session.media_id]);
 return r.rows[0];
}
async function getMediaUploadStatus(req,res,user,url){
 const id=String(url.searchParams.get("id")||"");
 if(!/^[0-9a-f-]{36}$/i.test(id))return json(res,400,{error:"Invalid job id"});
 await ensureMediaCompletionJobsTable();
 const r=await pool.query("SELECT id,status,error,media_id,completed_at FROM public.media_upload_completion_jobs WHERE id=$1 AND owner_id=$2",[id,user.id]);
 if(!r.rows[0])return json(res,404,{error:"Upload completion job not found"});
 return json(res,200,r.rows[0]);
}
async function claimMediaCompletionJob(){
 const db=await pool.connect();
 try{
  await db.query("BEGIN");
  const picked=await db.query(`SELECT id FROM public.media_upload_completion_jobs
   WHERE status='queued' OR (status='processing' AND locked_at < now()-interval '20 minutes')
   ORDER BY created_at ASC FOR UPDATE SKIP LOCKED LIMIT 1`);
  if(!picked.rows[0]){await db.query("COMMIT");return null;}
  const updated=await db.query(`UPDATE public.media_upload_completion_jobs
   SET status='processing',locked_at=now(),attempts=attempts+1,updated_at=now(),error=NULL
   WHERE id=$1 RETURNING *`,[picked.rows[0].id]);
  await db.query("COMMIT");return updated.rows[0];
 }catch(error){await db.query("ROLLBACK").catch(()=>{});throw error;}
 finally{db.release();}
}
async function processMediaCompletionJob(job){
 const found=await pool.query("SELECT * FROM public.media_upload_sessions WHERE id=$1 AND owner_id=$2",[job.upload_session_id,job.owner_id]);
 const session=found.rows[0];
 if(!session)throw new Error("Upload session expired before finalization");
 const nodeResult=await pool.query("SELECT id,name,namespace,bucket_name FROM public.storage_nodes WHERE id=$1 AND enabled=true",[session.storage_node_id]);
 const node=nodeResult.rows[0];if(!node)throw new Error("Storage bucket is unavailable");
 const {client,bucket}=clientFor(node);
 try{
  await client.send(new CompleteMultipartUploadCommand({Bucket:bucket,Key:session.object_key,UploadId:session.s3_upload_id,MultipartUpload:{Parts:(await pool.query("SELECT part_number,etag FROM public.media_upload_parts WHERE upload_session_id=$1 ORDER BY part_number",[session.id])).rows.map(p=>({PartNumber:Number(p.part_number),ETag:p.etag}))}}));
 }catch(error){
  // A timeout can happen after the object store has already completed the multipart upload.
  const head=await client.send(new HeadObjectCommand({Bucket:bucket,Key:session.object_key})).catch(()=>null);
  if(Number(head?.ContentLength)!==Number(session.file_size_bytes))throw error;
 }
 const mediaRow=await pool.query("SELECT media_type FROM public.media_items WHERE id=$1 AND owner_id=$2",[session.media_id,job.owner_id]);
 const mediaType=mediaRow.rows[0]?.media_type;
 if(mediaType==="image"&&session.original_name.match(/\.(jpe?g|png|heic|heif|webp|tiff?|avif|bmp|gif)$/i))
  await enqueueMetadataJob(job.owner_id,session.media_id,node,session.object_key,null);
 let thumbnailQueued=false;
 const videoMeta=await pool.query("SELECT duration_seconds FROM public.media_items WHERE id=$1 AND owner_id=$2",[session.media_id,job.owner_id]);
 if(mediaType==="video"&&/\.(mp4|m4v|mov|mkv|avi|webm|3gp|mts|m2ts|3g2)$/i.test(session.original_name)){
  await enqueueVideoThumbnailJob(job.owner_id,session.media_id,node,session.object_key,null,null,videoMeta.rows[0]?.duration_seconds);
  thumbnailQueued=true;
 }
 await pool.query("UPDATE public.media_items SET status='ready',updated_at=now() WHERE id=$1 AND owner_id=$2",[session.media_id,job.owner_id]);
 await pool.query("DELETE FROM public.media_upload_sessions WHERE id=$1",[session.id]);
 await pool.query("UPDATE public.media_upload_completion_jobs SET status='completed',error=NULL,locked_at=NULL,completed_at=now(),updated_at=now() WHERE id=$1",[job.id]);
 console.log("Media upload finalized",job.id,session.original_name,"thumbnailQueued:",thumbnailQueued);
}
let mediaCompletionBusy=false;
async function runMediaCompletionQueue(){
 if(mediaCompletionBusy)return;
 mediaCompletionBusy=true;
 try{
  const job=await claimMediaCompletionJob();
  if(!job)return;
  try{await processMediaCompletionJob(job);}
  catch(error){
   console.error("Media upload finalization failed",job.id,error?.stack||error);
   await pool.query("UPDATE public.media_upload_completion_jobs SET status=CASE WHEN attempts<4 THEN 'queued' ELSE 'failed' END,error=$1,locked_at=NULL,updated_at=now() WHERE id=$2",[String(error?.message||"Upload finalization failed").slice(0,1000),job.id]).catch(()=>{});
  }
 }catch(error){console.error("Media completion queue error",error?.message||error);}
 finally{mediaCompletionBusy=false;}
}
async function completeMediaUpload(req,res,user){
 const body=await readJsonBody(req),id=String(body.uploadId||"");
 if(!/^[0-9a-f-]{36}$/i.test(id))return json(res,400,{error:"Invalid upload id"});
 const found=await pool.query("SELECT * FROM public.media_upload_sessions WHERE id=$1 AND owner_id=$2",[id,user.id]),session=found.rows[0];
 if(!session){
  const existing=await pool.query("SELECT id,status FROM public.media_upload_completion_jobs WHERE upload_session_id=$1 AND owner_id=$2",[id,user.id]);
  if(existing.rows[0])return json(res,202,{jobId:existing.rows[0].id,status:existing.rows[0].status});
  return json(res,404,{error:"Upload session not found"});
 }
 const partsResult=await pool.query("SELECT part_number,etag,size_bytes FROM public.media_upload_parts WHERE upload_session_id=$1 ORDER BY part_number",[id]),parts=partsResult.rows;
 const total=parts.reduce((sum,p)=>sum+Number(p.size_bytes),0);
 if(!parts.length||total!==Number(session.file_size_bytes))return json(res,400,{error:"Файл передан не полностью. Повтори отправку недостающих частей."});
 for(let i=0;i<parts.length;i++){
  if(Number(parts[i].part_number)!==i+1)return json(res,400,{error:"В загрузке отсутствует часть "+(i+1)});
  if(i<parts.length-1&&Number(parts[i].size_bytes)<5*1024*1024)return json(res,400,{error:"Размер части файла слишком мал"});
 }
 const job=await enqueueMediaCompletionJob(session,user);
 runMediaCompletionQueue().catch(()=>{});
 return json(res,202,{ok:true,jobId:job.id,status:job.status,mediaId:session.media_id});
}
async function abortMediaUpload(req,res,user){
 const body=await readJsonBody(req),id=String(body.uploadId||"");
 if(!/^[0-9a-f-]{36}$/i.test(id))return json(res,400,{error:"Invalid upload id"});
 const found=await pool.query("SELECT * FROM public.media_upload_sessions WHERE id=$1 AND owner_id=$2",[id,user.id]),session=found.rows[0];
 if(!session)return json(res,200,{ok:true});
 const queued=await pool.query("SELECT id FROM public.media_upload_completion_jobs WHERE upload_session_id=$1 AND owner_id=$2 AND status IN ('queued','processing')",[id,user.id]);
 if(queued.rows[0])return json(res,202,{ok:true,finalizationInProgress:true});
 const nodeResult=await pool.query("SELECT id,name,namespace,bucket_name FROM public.storage_nodes WHERE id=$1",[session.storage_node_id]),node=nodeResult.rows[0];
 if(node){const {client,bucket}=clientFor(node);await client.send(new AbortMultipartUploadCommand({Bucket:bucket,Key:session.object_key,UploadId:session.s3_upload_id})).catch(error=>console.error("Could not abort media multipart upload:",error?.message||error));await removeReserved(user,session.media_id,node,session.object_key);}
 await pool.query("DELETE FROM public.media_upload_sessions WHERE id=$1",[id]);
 return json(res,200,{ok:true});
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
 await pool.query(`CREATE TABLE IF NOT EXISTS public.archive_upload_sessions (
  id uuid PRIMARY KEY, owner_id uuid NOT NULL, storage_node_id uuid NOT NULL,
  object_key text NOT NULL, original_name text NOT NULL, file_size_bytes bigint NOT NULL,
  s3_upload_id text NOT NULL, created_at timestamptz NOT NULL DEFAULT now()
 )`);
 await pool.query(`CREATE TABLE IF NOT EXISTS public.archive_upload_parts (
  upload_session_id uuid NOT NULL REFERENCES public.archive_upload_sessions(id) ON DELETE CASCADE,
  part_number integer NOT NULL, etag text NOT NULL, size_bytes bigint NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(upload_session_id,part_number)
 )`);
}

async function readJsonBody(req,maxBytes=65536){
 let raw="",size=0;
 for await(const chunk of req){size+=chunk.length;if(size>maxBytes)throw Object.assign(new Error("Request body is too large"),{status:413});raw+=chunk.toString("utf8");}
 if(!raw)return {};
 try{return JSON.parse(raw);}catch{throw Object.assign(new Error("Invalid JSON body"),{status:400});}
}
async function initArchiveUpload(req,res,user){
 await ensureArchiveJobsTable();
 const body=await readJsonBody(req),fileName=safeName(body.fileName),size=Number(body.size);
 if(!fileName.toLowerCase().endsWith(".zip"))return json(res,400,{error:"Поддерживаются только ZIP-архивы."});
 if(!Number.isSafeInteger(size)||size<1||size>25*1024**3)return json(res,413,{error:"ZIP-архив должен быть размером не более 25 ГБ."});
 const node=await chooseNode(),{client,bucket}=clientFor(node),id=crypto.randomUUID(),key="archive-jobs/"+user.id+"/"+id+".zip";
 const created=await client.send(new CreateMultipartUploadCommand({Bucket:bucket,Key:key,ContentType:"application/zip"}));
 if(!created.UploadId)throw new Error("Storage did not create a multipart upload");
 try{
  await pool.query("INSERT INTO public.archive_upload_sessions(id,owner_id,storage_node_id,object_key,original_name,file_size_bytes,s3_upload_id) VALUES($1,$2,$3,$4,$5,$6,$7)",
   [id,user.id,node.id,key,fileName,size,created.UploadId]);
 }catch(error){await client.send(new AbortMultipartUploadCommand({Bucket:bucket,Key:key,UploadId:created.UploadId})).catch(()=>{});throw error;}
 return json(res,200,{uploadId:id,partSize:20*1024*1024,fileName});
}
async function uploadArchivePart(req,res,user,url){
 const id=String(url.searchParams.get("id")||""),partNumber=Number(url.searchParams.get("partNumber"));
 if(!/^[0-9a-f-]{36}$/i.test(id)||!Number.isInteger(partNumber)||partNumber<1||partNumber>10000)return json(res,400,{error:"Invalid upload or part number"});
 const found=await pool.query("SELECT * FROM public.archive_upload_sessions WHERE id=$1 AND owner_id=$2",[id,user.id]),session=found.rows[0];
 if(!session)return json(res,404,{error:"Archive upload session not found"});
 const size=Number(req.headers["content-length"]||0);
 if(!Number.isSafeInteger(size)||size<1||size>256*1024*1024)return json(res,413,{error:"Upload part must be between 1 byte and 256 MB"});
 const nodeResult=await pool.query("SELECT id,name,namespace,bucket_name FROM public.storage_nodes WHERE id=$1 AND enabled=true",[session.storage_node_id]),node=nodeResult.rows[0];
 if(!node)throw new Error("Archive storage bucket is no longer available");
 const {client,bucket}=clientFor(node);
 const result=await client.send(new UploadPartCommand({Bucket:bucket,Key:session.object_key,UploadId:session.s3_upload_id,PartNumber:partNumber,Body:req,ContentLength:size}));
 if(!result.ETag)throw new Error("Storage did not return an ETag for the uploaded part");
 await pool.query(`INSERT INTO public.archive_upload_parts(upload_session_id,part_number,etag,size_bytes)
  VALUES($1,$2,$3,$4) ON CONFLICT(upload_session_id,part_number)
  DO UPDATE SET etag=EXCLUDED.etag,size_bytes=EXCLUDED.size_bytes,updated_at=now()`,[id,partNumber,result.ETag,size]);
 return json(res,200,{ok:true,partNumber});
}
async function completeArchiveUpload(req,res,user){
 const body=await readJsonBody(req),id=String(body.uploadId||"");
 if(!/^[0-9a-f-]{36}$/i.test(id))return json(res,400,{error:"Invalid upload id"});
 const found=await pool.query("SELECT * FROM public.archive_upload_sessions WHERE id=$1 AND owner_id=$2",[id,user.id]),session=found.rows[0];
 if(!session)return json(res,404,{error:"Archive upload session not found"});
 const partsResult=await pool.query("SELECT part_number,etag,size_bytes FROM public.archive_upload_parts WHERE upload_session_id=$1 ORDER BY part_number",[id]),parts=partsResult.rows;
 const total=parts.reduce((sum,p)=>sum+Number(p.size_bytes),0);
 if(!parts.length||total!==Number(session.file_size_bytes))return json(res,400,{error:"Архив передан не полностью. Повтори отправку незагруженных частей."});
 for(let i=0;i<parts.length;i++){if(Number(parts[i].part_number)!==i+1)return json(res,400,{error:"В загрузке отсутствует часть "+(i+1)});if(i<parts.length-1&&Number(parts[i].size_bytes)<5*1024*1024)return json(res,400,{error:"Размер части архива слишком мал"});}
 const nodeResult=await pool.query("SELECT id,name,namespace,bucket_name FROM public.storage_nodes WHERE id=$1 AND enabled=true",[session.storage_node_id]),node=nodeResult.rows[0];
 if(!node)throw new Error("Archive storage bucket is no longer available");
 const {client,bucket}=clientFor(node);
 await client.send(new CompleteMultipartUploadCommand({Bucket:bucket,Key:session.object_key,UploadId:session.s3_upload_id,MultipartUpload:{Parts:parts.map(p=>({PartNumber:Number(p.part_number),ETag:p.etag}))}}));
 const jobId=crypto.randomUUID();
 try{
  await pool.query("INSERT INTO public.archive_jobs(id,owner_id,storage_node_id,object_key,original_name,status) VALUES($1,$2,$3,$4,$5,'queued')",[jobId,user.id,session.storage_node_id,session.object_key,session.original_name]);
  await pool.query("DELETE FROM public.archive_upload_sessions WHERE id=$1",[id]);
 }catch(error){await client.send(new DeleteObjectCommand({Bucket:bucket,Key:session.object_key})).catch(()=>{});throw error;}
 return json(res,202,{jobId,status:"queued",fileName:session.original_name});
}
async function abortArchiveUpload(req,res,user){
 const body=await readJsonBody(req),id=String(body.uploadId||"");
 if(!/^[0-9a-f-]{36}$/i.test(id))return json(res,400,{error:"Invalid upload id"});
 const found=await pool.query("SELECT * FROM public.archive_upload_sessions WHERE id=$1 AND owner_id=$2",[id,user.id]),session=found.rows[0];
 if(!session)return json(res,200,{ok:true});
 const nodeResult=await pool.query("SELECT id,name,namespace,bucket_name FROM public.storage_nodes WHERE id=$1",[session.storage_node_id]),node=nodeResult.rows[0];
 if(node){const {client,bucket}=clientFor(node);await client.send(new AbortMultipartUploadCommand({Bucket:bucket,Key:session.object_key,UploadId:session.s3_upload_id})).catch(error=>console.error("Could not abort archive multipart upload:",error?.message||error));}
 await pool.query("DELETE FROM public.archive_upload_sessions WHERE id=$1",[id]);
 return json(res,200,{ok:true});
}

async function handleArchive(req,res,user){
 const busboy=Busboy({headers:req.headers,limits:{files:1,fileSize:25*1024**3,fields:5}});
 let uploadPromise=null,uploadError=null,result=null;
 busboy.on("file",(fieldName,stream,info)=>{
  if(fieldName!=="file"){stream.resume();return;}
  stream.on("limit",()=>{uploadError=Object.assign(new Error("ZIP-архив превышает лимит 25 ГБ."),{status:413});});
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
  const object=await client.send(new GetObjectCommand({Bucket:bucket,Key:job.object_key}));
  if(!object.Body)throw new Error("Archive object is empty");
  const stats=await processArchive(object.Body,{id:job.owner_id,email:"Oriant"});
  await pool.query("UPDATE public.archive_jobs SET status='completed',result=$1::jsonb,completed_at=now(),locked_at=NULL,updated_at=now() WHERE id=$2",[JSON.stringify(stats),job.id]);
  // Keep the source archive until the entire extraction loop has completed and the job is marked completed.
  await client.send(new DeleteObjectCommand({Bucket:bucket,Key:job.object_key})).catch(error=>console.error("Completed archive could not be deleted:",job.id,error?.message||error));
}
async function runArchiveWorker(){
 await ensureArchiveJobsTable();
 console.log("Oriant Photos archive batch started");
 let processed=0;
 try{
  for(;;){
   const job=await claimArchiveJob();
   if(!job)break;
   console.log("Processing archive job",job.id,job.original_name);
   try{await processArchiveJob(job);processed++;}
   catch(error){
    console.error("Archive job failed",job.id,error?.stack||error);
    await pool.query("UPDATE public.archive_jobs SET status='failed',error=$1,completed_at=now(),locked_at=NULL,updated_at=now() WHERE id=$2",[String(error?.message||"Archive processing failed").slice(0,1000),job.id]).catch(()=>{});
   }
  }
  console.log("Archive batch finished; processed:",processed);
 }finally{
  await pool.end().catch(()=>{});
 }
}



function cors(req,res){
  const origin=req.headers.origin||"";
  if(allowedOrigins.includes(origin)){res.setHeader("Access-Control-Allow-Origin",origin);res.setHeader("Vary","Origin");}
  else if(origin==="null"||origin==="file://"){res.setHeader("Access-Control-Allow-Origin","*");}
  res.setHeader("Access-Control-Allow-Methods","GET,HEAD,POST,OPTIONS");
  res.setHeader("Access-Control-Allow-Headers","Authorization,Content-Type,Range");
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
    (COALESCE(SUM(m.file_size_bytes),0)+COALESCE(SUM(m.preview_size_bytes),0))::bigint AS used_bytes,
    ((COALESCE(SUM(m.file_size_bytes),0)+COALESCE(SUM(m.preview_size_bytes),0))::numeric /
      (100::numeric * 1024 * 1024 * 1024)) AS fill_ratio
    FROM public.storage_nodes n
    LEFT JOIN public.media_items m ON m.storage_node_id=n.id AND m.deleted_at IS NULL
    WHERE n.enabled=true GROUP BY n.id ORDER BY fill_ratio ASC,n.priority ASC LIMIT 1`);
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
        const up=new Upload({client,params:{Bucket:bucket,Key:key,Body:stream,ContentType:"image/jpeg"},queueSize:2,partSize:5*1024*1024,leavePartsOnError:false});
        await up.done();
        await pool.query("UPDATE public.media_items SET thumbnail_key=$1,updated_at=now() WHERE id=$2 AND owner_id=$3",[key,mediaId,user.id]);
        result={ok:true,mediaId,purpose:"thumbnail"};
        return;
      }
      if(!mimeType.startsWith("image/")&&!mimeType.startsWith("video/"))throw new Error("Unsupported media type");
      if(!sizeHeader||sizeHeader>5*1024**3)throw new Error("File size must be between 1 byte and 5 GB");
      const captureAt=fields.capture_at?new Date(fields.capture_at):null;
      const validCapture=captureAt&&!Number.isNaN(captureAt.getTime())?captureAt.toISOString():null;
      const reservation=await reserveMedia(user,fileName,mimeType,sizeHeader,{captureAt:validCapture,width:fields.width,height:fields.height,duration:fields.duration,cameraMake:fields.camera_make,cameraModel:fields.camera_model});
      if(!reservation){stream.resume();throw Object.assign(new Error("Файл с таким названием уже есть в архиве: "+fileName),{status:409});}
      const {mediaId,node,key}=reservation;
      const {client,bucket}=clientFor(node);
      try{
        const up=new Upload({client,params:{Bucket:bucket,Key:key,Body:stream,ContentType:mimeType},queueSize:3,partSize:16*1024*1024,leavePartsOnError:false});
        await up.done();
        if(mimeType.startsWith("image/"))await enqueueMetadataJob(user.id,mediaId,node,key,fields.last_modified?new Date(Number(fields.last_modified)).toISOString():null);
        let thumbnailQueued=false;
        if(mimeType.startsWith("video/")){
          try{await enqueueVideoThumbnailJob(user.id,mediaId,node,key,fields.width,fields.height,fields.duration);thumbnailQueued=true;}
          catch(error){console.error("Could not enqueue HD video thumbnail:",mediaId,error?.message||error);}
        }
        await pool.query("UPDATE public.media_items SET status='ready',updated_at=now() WHERE id=$1 AND owner_id=$2",[mediaId,user.id]);
        result={ok:true,mediaId,storage:node.name,metadataQueued:mimeType.startsWith("image/"),thumbnailQueued};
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

async function handleMediaProxy(req,res,url){
 const mediaId=String(url.searchParams.get("mediaId")||"");
 const kind=String(url.searchParams.get("kind")||"");
 const expires=Number(url.searchParams.get("exp"));
 const signature=String(url.searchParams.get("sig")||"");
 if(!/^[0-9a-f-]{36}$/i.test(mediaId)||!["original","thumbnail","download"].includes(kind)||!Number.isInteger(expires)||expires<=Math.floor(Date.now()/1000)||expires>Math.floor(Date.now()/1000)+1900||!/^[a-f0-9]{64}$/i.test(signature)){
  return json(res,403,{error:"Invalid or expired media link"});
 }
 const payload=[ "00000000-0000-4000-8000-000000000001",mediaId,kind,expires ].join(":");
 const expected=crypto.createHmac("sha256",process.env.ORIANT_PHOTOS_PASSWORD||"").update(payload).digest();
 const supplied=Buffer.from(signature,"hex");
 if(supplied.length!==expected.length||!crypto.timingSafeEqual(supplied,expected))return json(res,403,{error:"Invalid media signature"});
 const found=await pool.query(
  "SELECT id,owner_id,storage_node_id,object_key,thumbnail_key,original_name,mime_type FROM public.media_items WHERE id=$1 AND owner_id=$2 AND deleted_at IS NULL AND status='ready'",
  [mediaId,"00000000-0000-4000-8000-000000000001"]
 );
 const row=found.rows[0];
 if(!row)return json(res,404,{error:"Media not found"});
 const key=kind==="thumbnail"?row.thumbnail_key:row.object_key;
 if(!key)return json(res,404,{error:"Media preview not found"});
 const nodeResult=await pool.query("SELECT id,name,namespace,bucket_name FROM public.storage_nodes WHERE id=$1 AND enabled=true",[row.storage_node_id]);
 const node=nodeResult.rows[0];if(!node)return json(res,503,{error:"Storage unavailable"});
 const {client,bucket}=clientFor(node);
 const range=String(req.headers.range||"");
 const object=await client.send(new GetObjectCommand({Bucket:bucket,Key:key,...(range?{Range:range}:{})}));
 const headers={
  "Content-Type":kind==="thumbnail"?"image/jpeg":(row.mime_type||"application/octet-stream"),
  ...(kind==="download"?{"Content-Disposition":"attachment; filename*=UTF-8''"+encodeURIComponent(row.original_name)}:{}),
  "Cache-Control":"private, max-age=300",
  "Accept-Ranges":"bytes",
  "X-Content-Type-Options":"nosniff"
 };
 if(object.ContentLength!==undefined)headers["Content-Length"]=String(object.ContentLength);
 if(object.ContentRange)headers["Content-Range"]=object.ContentRange;
 if(object.ETag)headers.ETag=object.ETag;
 res.writeHead(object.ContentRange?206:200,headers);
 if(req.method==="HEAD"){object.Body?.destroy?.();return res.end();}
 if(!object.Body)return res.end();
 object.Body.on("error",error=>{console.error("Media proxy stream failed:",error?.message||error);res.destroy(error);});
 object.Body.pipe(res);
}

const apiHandlers={
 "/api/health":healthApi,
 "/api/login":loginApi,
 "/api/media":mediaApi,
 "/api/preview-stream":previewStreamApi,
 "/api/public-download":publicDownloadApi,
 "/api/public-folder":publicFolderApi,
 "/api/public-open":publicOpenApi
};
async function dispatchApi(req,res,url){
 const handler=apiHandlers[url.pathname];
 if(!handler)return false;
 req.query=Object.fromEntries(url.searchParams.entries());
 req.body={};
 if(req.method==="POST"&&String(req.headers["content-type"]||"").includes("application/json")){
  const chunks=[];let total=0;
  for await(const chunk of req){total+=chunk.length;if(total>2*1024*1024){json(res,413,{error:"Request body is too large"});return true;}chunks.push(chunk);}
  try{req.body=chunks.length?JSON.parse(Buffer.concat(chunks).toString("utf8")):{};}
  catch{json(res,400,{error:"Invalid JSON body"});return true;}
 }
 res.status=function(code){res.statusCode=code;return res;};
 res.json=function(data){if(!res.headersSent)res.setHeader("Content-Type","application/json; charset=utf-8");res.end(JSON.stringify(data));return res;};
 try{await handler(req,res);}
 catch(error){console.error("API route failed:",url.pathname,error?.stack||error);if(!res.headersSent)json(res,error.status||500,{error:error.message||"Internal API error"});else res.end();}
 return true;
}
const server=http.createServer(async(req,res)=>{
  cors(req,res);
  if(req.method==="OPTIONS"){res.writeHead(204);return res.end();}
  const url=new URL(req.url,"http://localhost");
  if(url.pathname.startsWith("/api/")&&await dispatchApi(req,res,url))return;
  if(req.method==="GET"&&url.pathname==="/health")return json(res,200,{
    ok:true,databaseConfigured:!!process.env.DATABASE_URL,
    authConfigured:!!process.env.ORIANT_PHOTOS_PASSWORD,
    storage001Configured:!!(process.env.HF_S3_ACCESS_KEY_001&&process.env.HF_S3_SECRET_KEY_001),
    storage002Configured:!!(process.env.HF_S3_ACCESS_KEY_002&&process.env.HF_S3_SECRET_KEY_002)
  });
  if((req.method==="GET"||req.method==="HEAD")&&url.pathname==="/media-proxy"){try{return await handleMediaProxy(req,res,url);}catch(error){console.error("Media proxy error:",error?.stack||error);if(!res.headersSent)return json(res,error.$metadata?.httpStatusCode||500,{error:"Could not load media"});res.destroy(error);return;}}
  if(req.method==="GET"&&(url.pathname==="/archive-job"||url.pathname==="/media-upload/status")){try{const user=await auth(req);if(!user)return json(res,401,{error:"Sign in required"});return url.pathname==="/media-upload/status"?await getMediaUploadStatus(req,res,user,url):await getArchiveJob(req,res,user,url);}catch(error){console.error(error);return json(res,500,{error:"Could not read archive status"});}}
  if(req.method!=="POST"||!["/upload","/thumbnail","/upload-archive","/archive-upload/init","/archive-upload/part","/archive-upload/complete","/archive-upload/abort","/media-upload/init","/media-upload/part","/media-upload/complete","/media-upload/abort"].includes(url.pathname))return json(res,404,{error:"Not found"});
  try{
    const user=await auth(req);if(!user)return json(res,401,{error:"Sign in required"});
    if(url.pathname==="/media-upload/init")return await initMediaUpload(req,res,user);
    if(url.pathname==="/media-upload/part")return await uploadMediaPart(req,res,user,url);
    if(url.pathname==="/media-upload/complete")return await completeMediaUpload(req,res,user);
    if(url.pathname==="/media-upload/abort")return await abortMediaUpload(req,res,user);
    if(url.pathname==="/archive-upload/init")return await initArchiveUpload(req,res,user);
    if(url.pathname==="/archive-upload/part")return await uploadArchivePart(req,res,user,url);
    if(url.pathname==="/archive-upload/complete")return await completeArchiveUpload(req,res,user);
    if(url.pathname==="/archive-upload/abort")return await abortArchiveUpload(req,res,user);
    if(url.pathname==="/upload-archive")return handleArchive(req,res,user);
    return handleUpload(req,res,user,url.pathname==="/thumbnail"?"thumbnail":"original");
  }catch(error){console.error(error);return json(res,error.status||500,{error:error.message||"Internal error"});}
});
if(process.env.ARCHIVE_WORKER_MODE==="true"){runArchiveWorker().catch(error=>{console.error(error);process.exit(1);});}
else ensureMetadataJobsTable().then(async()=>{
 await cleanupExpiredUploadSessions();
 await ensureMediaCompletionJobsTable();
 setInterval(()=>runMediaCompletionQueue(),2000);
 setInterval(()=>cleanupExpiredUploadSessions().catch(error=>console.error("Upload session cleanup failed:",error?.message||error)),10*60*1000);
 server.listen(PORT,"0.0.0.0",()=>console.log("Oriant Photos worker listening on "+PORT));
}).catch(error=>{console.error("Metadata queue table init failed",error);process.exit(1);});
