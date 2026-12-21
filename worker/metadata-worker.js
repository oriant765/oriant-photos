import pg from "pg";
import exifr from "exifr";
import { S3Client, GetObjectCommand } from "@aws-sdk/client-s3";

const {Pool}=pg;
const pool=new Pool({connectionString:process.env.DATABASE_URL,ssl:{rejectUnauthorized:false},max:3,idleTimeoutMillis:10000});
const clients=new Map();
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));

function clientFor(node){
 const suffix=node.name==="Photos 001"?"001":"002";
 const accessKeyId=process.env["HF_S3_ACCESS_KEY_"+suffix];
 const secretAccessKey=process.env["HF_S3_SECRET_KEY_"+suffix];
 if(!accessKeyId||!secretAccessKey)throw new Error("Missing HF S3 credentials for "+node.name);
 const cacheKey=suffix+":"+accessKeyId;
 if(!clients.has(cacheKey))clients.set(cacheKey,new S3Client({
  region:"us-east-1",
  endpoint:"https://"+String(node.namespace).toLowerCase()+".s3.hf.co",
  forcePathStyle:true,
  credentials:{accessKeyId,secretAccessKey},
  requestChecksumCalculation:"WHEN_REQUIRED",
  responseChecksumValidation:"WHEN_REQUIRED"
 }));
 return {client:clients.get(cacheKey),bucket:node.bucket_name};
}
function captureDate(meta,fallback){
 const raw=meta?.DateTimeOriginal||meta?.CreateDate||meta?.MediaCreateDate||meta?.ModifyDate;
 if(raw instanceof Date&&!Number.isNaN(raw.getTime()))return raw.toISOString();
 if(typeof raw==="string"){
  const m=raw.match(/(\\d{4})[:\\-](\\d{2})[:\\-](\\d{2})[ T](\\d{2}):(\\d{2}):(\\d{2})/);
  if(m)return new Date(Number(m[1]),Number(m[2])-1,Number(m[3]),Number(m[4]),Number(m[5]),Number(m[6])).toISOString();
  const d=new Date(raw);if(!Number.isNaN(d.getTime()))return d.toISOString();
 }
 const d=fallback?new Date(fallback):new Date();
 return Number.isNaN(d.getTime())?new Date().toISOString():d.toISOString();
}
async function ensureTable(){
 await pool.query(`CREATE TABLE IF NOT EXISTS public.metadata_jobs(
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
}
async function claimJob(){
 const result=await pool.query(`WITH candidate AS(
  SELECT id FROM public.metadata_jobs
  WHERE status='pending' AND attempts<5
  ORDER BY created_at
  FOR UPDATE SKIP LOCKED LIMIT 1
 )
 UPDATE public.metadata_jobs j SET status='processing',attempts=attempts+1,updated_at=now()
 FROM candidate WHERE j.id=candidate.id
 RETURNING j.*`);
 return result.rows[0]||null;
}
async function processJob(job){
 const nodeResult=await pool.query("SELECT id,name,namespace,bucket_name FROM public.storage_nodes WHERE id=$1 AND enabled=true",[job.storage_node_id]);
 const node=nodeResult.rows[0];
 if(!node)throw new Error("Storage node unavailable");
 const {client,bucket}=clientFor(node);
 const response=await client.send(new GetObjectCommand({Bucket:bucket,Key:job.object_key}));
 const bytes=Buffer.from(await response.Body.transformToByteArray());
 let meta={};
 try{meta=await exifr.parse(bytes,{tiff:true,exif:true,xmp:true,iptc:false,icc:false})||{};}
 catch(error){console.warn("EXIF parse failed for media",job.media_id,error?.message||error);}
 await pool.query(`UPDATE public.media_items SET
  capture_at=$1,width=COALESCE($2,width),height=COALESCE($3,height),
  camera_make=COALESCE($4,camera_make),camera_model=COALESCE($5,camera_model),updated_at=now()
  WHERE id=$6 AND owner_id=$7`,
  [captureDate(meta,job.fallback_at),meta.ImageWidth||meta.ExifImageWidth||null,
   meta.ImageHeight||meta.ExifImageHeight||null,meta.Make||null,meta.Model||null,job.media_id,job.owner_id]);
 await pool.query("UPDATE public.metadata_jobs SET status='done',last_error=NULL,updated_at=now() WHERE id=$1",[job.id]);
 console.log("Metadata processed:",job.media_id);
}
async function loop(){
 await ensureTable();
 console.log("Oriant Photos metadata worker started");
 while(true){
  let job;
  try{job=await claimJob();}
  catch(error){console.error("Metadata queue claim failed:",error?.message||error);await sleep(5000);continue;}
  if(!job){await sleep(2500);continue;}
  try{await processJob(job);}
  catch(error){
   console.error("Metadata job failed:",job.media_id,error?.message||error);
   const terminal=Number(job.attempts)>=4;
   await pool.query("UPDATE public.metadata_jobs SET status=$1,last_error=$2,updated_at=now() WHERE id=$3",
    [terminal?"failed":"pending",String(error?.message||error).slice(0,1000),job.id]).catch(e=>console.error("Cannot update metadata job:",e.message));
   await sleep(1000);
  }
 }
}
loop().catch(error=>{console.error(error);process.exit(1);});
