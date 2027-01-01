import crypto from "node:crypto";
import pg from "pg";
import { S3Client, GetObjectCommand } from "@aws-sdk/client-s3";

const {Pool}=pg;
const pool=globalThis.__oriantPreviewStreamPool||new Pool({
  connectionString:process.env.DATABASE_URL,
  ssl:{rejectUnauthorized:false},
  max:2,
  idleTimeoutMillis:10000,
  connectionTimeoutMillis:10000
});
globalThis.__oriantPreviewStreamPool=pool;
const clients=new Map();
const secret=process.env.ORIANT_PHOTOS_PASSWORD;

function sign(value){
  return crypto.createHmac("sha256",secret).update(value).digest();
}
function verify(token){
  if(!secret||typeof token!=="string")return null;
  const parts=token.split(".");
  if(parts.length!==2)return null;
  try{
    const expected=sign(parts[0]),given=Buffer.from(parts[1],"base64url");
    if(given.length!==expected.length||!crypto.timingSafeEqual(given,expected))return null;
    const payload=JSON.parse(Buffer.from(parts[0],"base64url").toString("utf8"));
    if(!payload.id||!Number.isFinite(payload.exp)||payload.exp<=Math.floor(Date.now()/1000))return null;
    return payload;
  }catch{return null;}
}
export function createPreviewStreamUrl(mediaId){
  if(!secret)throw new Error("ORIANT_PHOTOS_PASSWORD is not configured");
  const payload=Buffer.from(JSON.stringify({id:mediaId,exp:Math.floor(Date.now()/1000)+21600})).toString("base64url");
  const token=payload+"."+sign(payload).toString("base64url");
  return "/api/preview-stream?token="+encodeURIComponent(token);
}
function getStorage(node){
  const suffix=node.name==="Photos 001"?"001":"002";
  const accessKeyId=process.env["HF_S3_ACCESS_KEY_"+suffix];
  const secretAccessKey=process.env["HF_S3_SECRET_KEY_"+suffix];
  if(!accessKeyId||!secretAccessKey)throw new Error("Storage credentials unavailable");
  const key=suffix+":"+accessKeyId;
  if(!clients.has(key))clients.set(key,new S3Client({
    region:"us-east-1",
    endpoint:"https://"+String(node.namespace).toLowerCase()+".s3.hf.co",
    forcePathStyle:true,
    credentials:{accessKeyId,secretAccessKey},
    requestChecksumCalculation:"WHEN_REQUIRED",
    responseChecksumValidation:"WHEN_REQUIRED"
  }));
  return {client:clients.get(key),bucket:node.bucket_name};
}
export default async function handler(req,res){
  if(req.method!=="GET"&&req.method!=="HEAD")return res.status(405).end("Method not allowed");
  try{
    const payload=verify(String(req.query.token||""));
    if(!payload)return res.status(403).end("Preview link expired");
    const result=await pool.query(
      `SELECT m.preview_key,m.object_key,m.mime_type,m.media_type,
              n.name AS node_name,n.namespace,n.bucket_name
       FROM public.media_items m
       JOIN public.storage_nodes n ON n.id=m.storage_node_id AND n.enabled=true
       WHERE m.id=$1 AND m.owner_id='00000000-0000-4000-8000-000000000001'
         AND m.deleted_at IS NULL AND m.status='ready'
       LIMIT 1`,
      [payload.id]
    );
    const row=result.rows[0];
    if(!row)return res.status(404).end("Video not found");
    const {client,bucket}=getStorage({name:row.node_name,namespace:row.namespace,bucket_name:row.bucket_name});
    const range=typeof req.headers.range==="string"?req.headers.range:undefined;
    const object=await client.send(new GetObjectCommand({
      Bucket:bucket,Key:row.preview_key||row.object_key,...(range?{Range:range}:{})
    }));
    res.status(object.ContentRange?206:200);
    res.setHeader("Content-Type",row.media_type==="video"?"video/mp4":(row.mime_type||"application/octet-stream"));
    res.setHeader("Content-Disposition","inline");
    res.setHeader("Accept-Ranges","bytes");
    res.setHeader("Cache-Control","private, max-age=300");
    if(object.ContentLength!=null)res.setHeader("Content-Length",String(object.ContentLength));
    if(object.ContentRange)res.setHeader("Content-Range",object.ContentRange);
    if(req.method==="HEAD"){res.end();return;}
    if(object.Body&&typeof object.Body.pipe==="function"){
      object.Body.on("error",error=>{console.error("Preview stream error:",error);if(!res.headersSent)res.status(502);res.end();});
      res.on("close",()=>{if(!res.writableEnded)object.Body.destroy?.();});
      object.Body.pipe(res);
    }else{
      const bytes=await object.Body.transformToByteArray();
      res.end(Buffer.from(bytes));
    }
  }catch(error){
    const status=error?.$metadata?.httpStatusCode===416?416:500;
    if(status===416&&error?.$response?.headers?.["content-range"])res.setHeader("Content-Range",error.$response.headers["content-range"]);
    console.error("Preview stream API:",error);
    if(!res.headersSent)return res.status(status).end(status===416?"Range not satisfiable":"Could not stream preview");
    res.end();
  }
}
