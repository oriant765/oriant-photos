import http from "node:http";
import crypto from "node:crypto";
import Busboy from "busboy";
import pg from "pg";
const { Pool } = pg;
import { S3Client, DeleteObjectCommand } from "@aws-sdk/client-s3";
import { Upload } from "@aws-sdk/lib-storage";

const PORT=Number(process.env.PORT||3000);
const pool=new Pool({connectionString:process.env.DATABASE_URL,ssl:{rejectUnauthorized:false},max:4,idleTimeoutMillis:10000});
const s3Clients=new Map();
const allowedOrigins=(process.env.FRONTEND_ORIGIN||"").split(",").map(x=>x.trim()).filter(Boolean);
const json=(res,status,data)=>{res.writeHead(status,{"Content-Type":"application/json","Cache-Control":"no-store"});res.end(JSON.stringify(data));};
const safeName=(s)=>String(s||"file").normalize("NFKC").replace(/[^\p{L}\p{N}._-]+/gu,"_").slice(0,140)||"file";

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
      const mediaId=crypto.randomUUID();
      const captureAt=fields.capture_at?new Date(fields.capture_at):null;
      const validCapture=captureAt&&!Number.isNaN(captureAt.getTime())?captureAt.toISOString():null;
      const key=user.id+"/"+new Date().getUTCFullYear()+"/"+mediaId+"-"+fileName;
      await pool.query(`INSERT INTO public.media_items
        (id,owner_id,original_name,mime_type,media_type,file_size_bytes,storage_node_id,object_key,capture_at,width,height,duration_seconds,camera_make,camera_model,status)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,'uploading')`,
        [mediaId,user.id,fileName,mimeType,mimeType.startsWith("image/")?"image":"video",sizeHeader,node.id,key,validCapture,fields.width||null,fields.height||null,fields.duration||null,fields.camera_make||null,fields.camera_model||null]);
      try{
        const up=new Upload({client,params:{Bucket:bucket,Key:key,Body:stream,ContentType:mimeType},queueSize:3,partSize:16*1024*1024,leavePartsOnError:false});
        await up.done();
        await pool.query("UPDATE public.media_items SET status='ready',updated_at=now() WHERE id=$1 AND owner_id=$2",[mediaId,user.id]);
        result={ok:true,mediaId,storage:node.name};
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
      if(uploadError)return json(res,400,{error:uploadError.message||"Upload failed"});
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
    authConfigured:!!(process.env.SUPABASE_URL&&process.env.SUPABASE_ANON_KEY),
    storage001Configured:!!(process.env.HF_S3_ACCESS_KEY_001&&process.env.HF_S3_SECRET_KEY_001),
    storage002Configured:!!(process.env.HF_S3_ACCESS_KEY_002&&process.env.HF_S3_SECRET_KEY_002)
  });
  if(req.method!=="POST"||(url.pathname!=="/upload"&&url.pathname!=="/thumbnail"))return json(res,404,{error:"Not found"});
  try{
    const user=await auth(req);if(!user)return json(res,401,{error:"Sign in required"});
    return handleUpload(req,res,user,url.pathname==="/thumbnail"?"thumbnail":"original");
  }catch(error){console.error(error);return json(res,500,{error:error.message||"Internal error"});}
});
server.listen(PORT,"0.0.0.0",()=>console.log("Oriant Photos worker listening on "+PORT));
