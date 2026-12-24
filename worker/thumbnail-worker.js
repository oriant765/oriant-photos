import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";
import fs from "node:fs/promises";
import { spawn } from "node:child_process";
import pg from "pg";
import { S3Client, GetObjectCommand, PutObjectCommand } from "@aws-sdk/client-s3";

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
  region:"us-east-1",endpoint:"https://"+String(node.namespace).toLowerCase()+".s3.hf.co",
  forcePathStyle:true,credentials:{accessKeyId,secretAccessKey},
  requestChecksumCalculation:"WHEN_REQUIRED",responseChecksumValidation:"WHEN_REQUIRED"
 }));
 return {client:clients.get(cacheKey),bucket:node.bucket_name};
}
async function ensureTable(){
 await pool.query(`CREATE TABLE IF NOT EXISTS public.video_thumbnail_jobs(
  id uuid PRIMARY KEY, owner_id uuid NOT NULL, media_id uuid NOT NULL UNIQUE,
  storage_node_id uuid NOT NULL, object_key text NOT NULL, width integer, height integer,
  duration_seconds double precision, status text NOT NULL DEFAULT 'pending', attempts integer NOT NULL DEFAULT 0,
  last_error text, locked_at timestamptz, created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
 )`);
 await pool.query("CREATE INDEX IF NOT EXISTS video_thumbnail_jobs_pending_idx ON public.video_thumbnail_jobs(status,created_at)");
}
async function claimJob(){
 const db=await pool.connect();
 try{
  await db.query("BEGIN");
  const picked=await db.query(`SELECT id FROM public.video_thumbnail_jobs
   WHERE (status='pending' AND attempts<5) OR (status='processing' AND locked_at<now()-interval '20 minutes')
   ORDER BY created_at FOR UPDATE SKIP LOCKED LIMIT 1`);
  if(!picked.rows[0]){await db.query("COMMIT");return null;}
  const result=await db.query("UPDATE public.video_thumbnail_jobs SET status='processing',attempts=attempts+1,locked_at=now(),updated_at=now(),last_error=NULL WHERE id=$1 RETURNING *",[picked.rows[0].id]);
  await db.query("COMMIT");return result.rows[0];
 }catch(error){await db.query("ROLLBACK").catch(()=>{});throw error;}
 finally{db.release();}
}
function runFfmpeg(args,inputStream){
 return new Promise((resolve,reject)=>{
  const child=spawn("ffmpeg",args,{stdio:["pipe","ignore","pipe"]});
  let stderr="";
  child.stderr.on("data",chunk=>{if(stderr.length<12000)stderr+=chunk.toString();});
  child.on("error",reject);
  child.on("close",code=>code===0?resolve():reject(new Error("ffmpeg exited "+code+": "+stderr.slice(-2500))));
  inputStream.on("error",error=>child.stdin.destroy(error));
  child.stdin.on("error",error=>{if(error.code!=="EPIPE")console.warn("ffmpeg input pipe:",error.message);});
  inputStream.pipe(child.stdin);
 });
}
async function extractThumbnail(job,node){
 const {client,bucket}=clientFor(node);
 const object=await client.send(new GetObjectCommand({Bucket:bucket,Key:job.object_key}));
 if(!object.Body)throw new Error("Video object is empty");
 const tempDir=await fs.mkdtemp(path.join(os.tmpdir(),"oriant-thumb-"));
 const clipPath=path.join(tempDir,"preview-1080.mp4");
 const thumbPath=path.join(tempDir,"thumbnail.jpg");
 try{
  // Decode and transcode only the first six seconds. The source object is never modified.
  await runFfmpeg([
   "-hide_banner","-loglevel","error","-i","pipe:0","-t","6",
   "-vf","scale=1920:1080:force_original_aspect_ratio=decrease:force_divisible_by=2",
   "-c:v","libx264","-preset","ultrafast","-crf","29","-an","-sn","-dn","-movflags","+faststart","-y",clipPath
  ],object.Body);
  const duration=Number(job.duration_seconds);
  const frameAt=Number.isFinite(duration)&&duration>0?Math.max(0,Math.min(5,duration-0.15)):5;
  await new Promise((resolve,reject)=>{
   const child=spawn("ffmpeg",["-hide_banner","-loglevel","error","-ss",String(frameAt),"-i",clipPath,"-frames:v","1","-vf","scale=480:480:force_original_aspect_ratio=decrease","-q:v","3","-y",thumbPath],{stdio:["ignore","ignore","pipe"]});
   let stderr="";child.stderr.on("data",b=>{if(stderr.length<8000)stderr+=b.toString();});
   child.on("error",reject);child.on("close",code=>code===0?resolve():reject(new Error("Thumbnail extraction failed: "+stderr.slice(-2000))));
  });
  const image=await fs.readFile(thumbPath);
  const key="thumbnails/"+job.owner_id+"/"+job.media_id+".jpg";
  await client.send(new PutObjectCommand({Bucket:bucket,Key:key,Body:image,ContentType:"image/jpeg",CacheControl:"public, max-age=31536000, immutable"}));
  await pool.query("UPDATE public.media_items SET thumbnail_key=$1,updated_at=now() WHERE id=$2 AND owner_id=$3 AND deleted_at IS NULL",[key,job.media_id,job.owner_id]);
  console.log("HD video thumbnail ready:",job.media_id,job.width+"x"+job.height);
 }finally{await fs.rm(tempDir,{recursive:true,force:true}).catch(()=>{});}
}
async function processJob(job){
 const result=await pool.query("SELECT id,name,namespace,bucket_name FROM public.storage_nodes WHERE id=$1 AND enabled=true",[job.storage_node_id]);
 const node=result.rows[0];if(!node)throw new Error("Storage node unavailable");
 await extractThumbnail(job,node);
 await pool.query("UPDATE public.video_thumbnail_jobs SET status='done',locked_at=NULL,last_error=NULL,updated_at=now() WHERE id=$1",[job.id]);
}
async function loop(){
 await ensureTable();
 console.log("Oriant Photos HD thumbnail worker started");
 while(true){
  let job;
  try{job=await claimJob();}
  catch(error){console.error("Thumbnail queue claim failed:",error?.message||error);await sleep(4000);continue;}
  if(!job){await sleep(2000);continue;}
  try{console.log("Processing HD thumbnail:",job.media_id);await processJob(job);}
  catch(error){
   console.error("HD thumbnail failed:",job.media_id,error?.stack||error);
   const terminal=Number(job.attempts)>=5;
   await pool.query("UPDATE public.video_thumbnail_jobs SET status=$1,locked_at=NULL,last_error=$2,updated_at=now() WHERE id=$3",
    [terminal?"failed":"pending",String(error?.message||error).slice(0,1500),job.id]).catch(()=>{});
   await sleep(1200);
  }
 }
}
loop().catch(error=>{console.error(error);process.exit(1);});
