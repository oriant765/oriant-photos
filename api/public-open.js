import pg from "pg";
import { S3Client, GetObjectCommand } from "@aws-sdk/client-s3";

const {Pool}=pg;
const pool=globalThis.__oriantPhotosOpenPool||new Pool({
  connectionString:process.env.DATABASE_URL,
  ssl:{rejectUnauthorized:false},
  max:2,
  idleTimeoutMillis:10000,
  connectionTimeoutMillis:10000
});
globalThis.__oriantPhotosOpenPool=pool;
const clients=new Map();

function storageConfig(node){
  const suffix=node.name==="Photos 001"?"001":"002";
  const accessKeyId=process.env["HF_S3_ACCESS_KEY_"+suffix];
  const secretAccessKey=process.env["HF_S3_SECRET_KEY_"+suffix];
  if(!accessKeyId||!secretAccessKey)throw new Error("Storage unavailable");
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

function encodedFilename(name){
  return encodeURIComponent(String(name||"file").normalize("NFKC"))
    .replace(/['()*]/g,char=>"%"+char.charCodeAt(0).toString(16).toUpperCase());
}

export default async function handler(req,res){
  if(req.method!=="GET"&&req.method!=="HEAD")return res.status(405).end("Method not allowed");
  try{
    const token=String(req.query.token||"");
    const mediaId=String(req.query.id||"");
    if(!/^[a-f0-9]{48}$/i.test(token)||!mediaId)return res.status(404).end("Файл не найден.");
    const result=await pool.query(
      `SELECT m.original_name,m.mime_type,m.object_key,m.storage_node_id,
              n.name AS node_name,n.namespace,n.bucket_name
       FROM public.media_folder_items fi
       JOIN public.media_folders f ON f.id=fi.folder_id
       JOIN public.media_items m ON m.id=fi.media_id
       JOIN public.storage_nodes n ON n.id=m.storage_node_id AND n.enabled=true
       WHERE f.share_token=$1 AND m.id=$2 AND fi.owner_id::text=m.owner_id
         AND m.deleted_at IS NULL AND m.status='ready'
       LIMIT 1`,
      [token,mediaId]
    );
    const row=result.rows[0];
    if(!row)return res.status(404).end("Файл не найден.");
    const {client,bucket}=storageConfig({name:row.node_name,namespace:row.namespace,bucket_name:row.bucket_name});
    const range=typeof req.headers.range==="string"?req.headers.range:undefined;
    const object=await client.send(new GetObjectCommand({
      Bucket:bucket,Key:row.object_key,...(range?{Range:range}:{})
    }));
    const fallback=String(row.original_name||"file").replace(/[^\x20-\x7E]|[\r\n"]/g,"_");
    res.status(object.ContentRange?206:200);
    res.setHeader("Content-Type",row.mime_type||"application/octet-stream");
    res.setHeader("Content-Disposition",`inline; filename="${fallback}"; filename*=UTF-8''${encodedFilename(row.original_name)}`);
    res.setHeader("Accept-Ranges","bytes");
    res.setHeader("Cache-Control","private, no-store");
    if(object.ContentLength!=null)res.setHeader("Content-Length",String(object.ContentLength));
    if(object.ContentRange)res.setHeader("Content-Range",object.ContentRange);
    if(req.method==="HEAD"){res.end();return;}
    if(object.Body&&typeof object.Body.pipe==="function"){
      object.Body.on("error",error=>{console.error("Public open stream:",error);if(!res.headersSent)res.status(502);res.end();});
      object.Body.pipe(res);
    }else{
      const bytes=await object.Body.transformToByteArray();
      res.end(Buffer.from(bytes));
    }
  }catch(error){
    console.error("Public open API:",error);
    if(!res.headersSent)return res.status(500).end("Не удалось открыть оригинал.");
    res.end();
  }
}
