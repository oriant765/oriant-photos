import pg from "pg";
import { S3Client, GetObjectCommand } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
const {Pool}=pg;
const pool=globalThis.__oriantPhotosPublicPool||new Pool({connectionString:process.env.DATABASE_URL,ssl:{rejectUnauthorized:false},max:2,idleTimeoutMillis:10000,connectionTimeoutMillis:10000});
globalThis.__oriantPhotosPublicPool=pool;
const clients=new Map();
const send=(res,status,data)=>res.status(status).setHeader("Cache-Control","no-store").json(data);
function storageConfig(node){
 const suffix=node.name==="Photos 001"?"001":"002";
 const accessKeyId=process.env["HF_S3_ACCESS_KEY_"+suffix],secretAccessKey=process.env["HF_S3_SECRET_KEY_"+suffix];
 if(!accessKeyId||!secretAccessKey)throw new Error("Storage unavailable");
 const key=suffix+":"+accessKeyId;
 if(!clients.has(key))clients.set(key,new S3Client({region:"us-east-1",endpoint:"https://"+String(node.namespace).toLowerCase()+".s3.hf.co",forcePathStyle:true,credentials:{accessKeyId,secretAccessKey},requestChecksumCalculation:"WHEN_REQUIRED",responseChecksumValidation:"WHEN_REQUIRED"}));
 return {client:clients.get(key),bucket:node.bucket_name};
}
export default async function handler(req,res){
 if(req.method!=="GET")return send(res,405,{error:"Method not allowed"});
 try{
  const token=String(req.query.token||"");
  if(!/^[a-f0-9]{48}$/i.test(token))return send(res,404,{error:"Публичная папка не найдена."});
  const folderResult=await pool.query("SELECT id,name FROM public.media_folders WHERE share_token=$1",[token]);
  const folder=folderResult.rows[0];
  if(!folder)return send(res,404,{error:"Публичная папка не найдена или ссылка отключена."});
  const result=await pool.query(
   `SELECT m.id,m.original_name,m.mime_type,m.media_type,m.file_size_bytes,m.capture_at,m.width,m.height,m.duration_seconds,m.storage_node_id,m.object_key,m.thumbnail_key,m.preview_key
    FROM public.media_folder_items fi JOIN public.media_items m ON m.id=fi.media_id
    WHERE fi.folder_id=$1 AND fi.owner_id::text=m.owner_id AND m.deleted_at IS NULL AND m.status='ready'
    ORDER BY COALESCE(m.capture_at,m.created_at) DESC,m.id DESC`,
   [folder.id]
  );
  const nodes=new Map();
  const items=await Promise.all(result.rows.map(async row=>{
   if(!nodes.has(row.storage_node_id)){
    const n=await pool.query("SELECT id,name,namespace,bucket_name FROM public.storage_nodes WHERE id=$1 AND enabled=true",[row.storage_node_id]);
    if(n.rows[0])nodes.set(row.storage_node_id,n.rows[0]);
   }
   const node=nodes.get(row.storage_node_id);
   if(!node)return null;
   const {client,bucket}=storageConfig(node);
   const isVideo=row.media_type==="video";
   const has1080Preview=isVideo&&!!row.preview_key;
   const previewKey=isVideo?(row.preview_key||row.object_key):(row.thumbnail_key||row.object_key);
   const previewContentType=has1080Preview?"video/mp4":(!isVideo&&row.thumbnail_key?"image/jpeg":row.mime_type||"application/octet-stream");
   const previewUrl=await getSignedUrl(client,new GetObjectCommand({Bucket:bucket,Key:previewKey,ResponseContentType:previewContentType,ResponseContentDisposition:"inline"}),{expiresIn:21600});
   const downloadUrl=await getSignedUrl(client,new GetObjectCommand({Bucket:bucket,Key:row.object_key,ResponseContentType:row.mime_type||"application/octet-stream",ResponseContentDisposition:"attachment; filename*=UTF-8''"+encodeURIComponent(row.original_name)}),{expiresIn:21600});
   return {id:row.id,original_name:row.original_name,mime_type:row.mime_type,media_type:row.media_type,file_size_bytes:row.file_size_bytes,capture_at:row.capture_at,width:row.width,height:row.height,duration_seconds:row.duration_seconds,preview_url:previewUrl,download_url:"/api/public-download?token="+encodeURIComponent(token)+"&id="+encodeURIComponent(row.id)};
  }));
  return send(res,200,{folder:{name:folder.name},items:items.filter(Boolean),total:items.filter(Boolean).length});
 }catch(error){console.error("Public folder API:",error);return send(res,500,{error:"Не удалось открыть папку."});}
}
