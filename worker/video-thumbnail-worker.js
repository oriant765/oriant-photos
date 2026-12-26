import pg from "pg";
import { S3Client, GetObjectCommand, PutObjectCommand } from "@aws-sdk/client-s3";
import ffmpegPath from "ffmpeg-static";
import { spawn } from "node:child_process";
import { createReadStream, createWriteStream } from "node:fs";
import { pipeline } from "node:stream/promises";
import { mkdtemp, rm, stat, mkdir, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import crypto from "node:crypto";

const {Pool}=pg;
const pool=new Pool({connectionString:process.env.DATABASE_URL,ssl:{rejectUnauthorized:false},max:3,idleTimeoutMillis:10000,connectionTimeoutMillis:10000});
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
function runFfmpeg(args){
 return new Promise((resolve,reject)=>{
  const child=spawn(ffmpegPath,args,{stdio:["ignore","ignore","pipe"]});
  let errorText="";
  child.stderr.on("data",chunk=>{errorText=(errorText+chunk.toString()).slice(-5000);});
  child.on("error",reject);
  child.on("close",code=>code===0?resolve(errorText):reject(new Error("FFmpeg exited "+code+" (signal "+(child.signalCode||"none")+"): "+errorText)));
 });
}
function runFfmpegFromStream(args,inputStream){
 return new Promise((resolve,reject)=>{
  const child=spawn(ffmpegPath,args,{stdio:["pipe","ignore","pipe"]});
  let errorText="";
  child.stderr.on("data",chunk=>{errorText=(errorText+chunk.toString()).slice(-5000);});
  child.on("error",reject);
  child.on("close",code=>code===0?resolve():reject(new Error("FFmpeg stream transcode exited "+code+" (signal "+(child.signalCode||"none")+"): "+errorText)));
  inputStream.on("error",error=>child.stdin.destroy(error));
  child.stdin.on("error",error=>{if(error.code!=="EPIPE")console.warn("FFmpeg input stream:",error.message);});
  inputStream.pipe(child.stdin);
 });
}
async function ensureTable(){
 await pool.query(`CREATE TABLE IF NOT EXISTS public.video_thumbnail_jobs (
  id uuid PRIMARY KEY, owner_id uuid NOT NULL, media_id uuid NOT NULL UNIQUE,
  storage_node_id uuid NOT NULL, object_key text NOT NULL, duration_seconds double precision,
  status text NOT NULL DEFAULT 'pending', attempts integer NOT NULL DEFAULT 0,
  locked_at timestamptz, last_error text, created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
 )`);
 await pool.query("CREATE INDEX IF NOT EXISTS video_thumbnail_jobs_queue_idx ON public.video_thumbnail_jobs(status,created_at)");
}
async function claimJob(){
 const db=await pool.connect();
 try{
  await db.query("BEGIN");
  const picked=await db.query(`SELECT id FROM public.video_thumbnail_jobs
   WHERE status='pending' OR (status='processing' AND locked_at < now()-interval '30 minutes')
   ORDER BY created_at FOR UPDATE SKIP LOCKED LIMIT 1`);
  if(!picked.rows[0]){await db.query("COMMIT");return null;}
  const result=await db.query(`UPDATE public.video_thumbnail_jobs SET status='processing',
   locked_at=now(),attempts=attempts+1,updated_at=now(),last_error=NULL
   WHERE id=$1 RETURNING *`,[picked.rows[0].id]);
  await db.query("COMMIT");return result.rows[0];
 }catch(error){await db.query("ROLLBACK").catch(()=>{});throw error;}
 finally{db.release();}
}
async function processJob(job){
 const nodeResult=await pool.query("SELECT id,name,namespace,bucket_name FROM public.storage_nodes WHERE id=$1 AND enabled=true",[job.storage_node_id]);
 const node=nodeResult.rows[0];if(!node)throw new Error("Video storage node unavailable");
 const {client,bucket}=clientFor(node);
 const work=await mkdtemp(join(tmpdir(),"oriant-video-thumb-"));
 const original=join(work,"original-video"),preview=join(work,"preview-1080.mp4"),thumbnail=join(work,"thumbnail.jpg");
 try{
  const object=await client.send(new GetObjectCommand({Bucket:bucket,Key:job.object_key}));
  if(!object.Body)throw new Error("Original video is empty");
  // Download to disk first: many camera MP4 files store the moov index at the end,
  // so FFmpeg cannot reliably decode them from a stream that is cut off after eight seconds.
  await pipeline(object.Body,createWriteStream(original));
  const duration=Math.max(0,Number(job.duration_seconds)||0);
  // Transcode the complete video for smooth 1080p preview; original upload remains untouched.
  await runFfmpeg(["-hide_banner","-loglevel","error","-y","-threads","1","-filter_threads","1","-filter_complex_threads","1","-i",original,
   "-map","0:v:0","-map","0:a?","-map_metadata","0","-vf","scale=w='min(1920,iw)':h='min(1920,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2",
   "-c:v","libx264","-threads","1","-preset","veryfast","-profile:v","main","-level:v","4.1","-pix_fmt","yuv420p","-crf","27","-maxrate","4M","-bufsize","8M","-c:a","aac","-b:a","96k","-ac","2","-sn","-dn","-max_muxing_queue_size","2048","-movflags","+faststart",preview]);

  // Sample frames across the preview and choose the brightest one. This avoids
  // black camera startup screens, fades and dark transitions at a fixed timestamp.
  const framesDir=join(work,"frames");
  await mkdir(framesDir,{recursive:true});
  const framePattern=join(framesDir,"frame-%02d.jpg");
  let frameLog="";
  try{
   frameLog=await runFfmpeg(["-hide_banner","-loglevel","info","-y","-threads","1","-filter_threads","1","-i",preview,
    "-vf","fps=1,scale=480:-2,signalstats,metadata=print",
    "-frames:v","8","-q:v","3",framePattern]);
  }catch(sampleError){
   console.warn("Multi-frame thumbnail sampling failed; using fallback:",sampleError.message);
  }
  const names=(await readdir(framesDir)).filter(name=>/^frame-\d+\.jpg$/.test(name)).sort();
  if(names.length){
   const brightness=[...frameLog.matchAll(/lavfi\.signalstats\.YAVG=([0-9.]+)/g)].map(match=>Number(match[1]));
   let bestIndex=0;
   for(let i=1;i<names.length;i++){
    if((brightness[i]??-1)>(brightness[bestIndex]??-1))bestIndex=i;
   }
   await pipeline(createReadStream(join(framesDir,names[bestIndex])),createWriteStream(thumbnail));
  }else{
   // Very short or variable-frame-rate clips may not yield an fps=1 sample.
   const frameTime=duration>0?Math.max(0,Math.min(5,duration-0.15)):1;
   try{
    await runFfmpeg(["-hide_banner","-loglevel","error","-y","-threads","1","-filter_threads","1","-ss",String(frameTime),"-i",preview,
     "-frames:v","1","-vf","scale=480:-2","-q:v","3",thumbnail]);
   }catch(frameError){
    await runFfmpeg(["-hide_banner","-loglevel","error","-y","-threads","1","-filter_threads","1","-i",preview,
     "-frames:v","1","-vf","scale=480:-2","-q:v","3",thumbnail]);
   }
  }
  const info=await stat(thumbnail);if(!info.size)throw new Error("FFmpeg generated an empty thumbnail");
  const key="thumbnails/"+job.owner_id+"/"+job.media_id+".jpg";
  await client.send(new PutObjectCommand({Bucket:bucket,Key:key,Body:createReadStream(thumbnail),ContentType:"image/jpeg",ContentLength:info.size,CacheControl:"public, max-age=31536000, immutable"}));
  const previewInfo=await stat(preview);
  if(!previewInfo.size)throw new Error("FFmpeg generated an empty 1080p preview");
  const previewKey="previews/"+job.owner_id+"/"+job.media_id+"-1080.mp4";
  await client.send(new PutObjectCommand({Bucket:bucket,Key:previewKey,Body:createReadStream(preview),ContentType:"video/mp4",ContentLength:previewInfo.size,CacheControl:"private, max-age=31536000, immutable"}));
  await pool.query("UPDATE public.media_items SET thumbnail_key=$1,preview_key=$2,preview_size_bytes=$3,updated_at=now() WHERE id=$4 AND owner_id=$5",[key,previewKey,previewInfo.size,job.media_id,job.owner_id]);
  await pool.query("UPDATE public.video_thumbnail_jobs SET status='done',locked_at=NULL,last_error=NULL,updated_at=now() WHERE id=$1",[job.id]);
  console.log("Video thumbnail created:",job.media_id);
 }finally{await rm(work,{recursive:true,force:true}).catch(()=>{});}
}
let stopping=false;
process.on("SIGTERM",()=>{stopping=true;console.log("Video thumbnail worker received SIGTERM; finishing current job before shutdown");});
process.on("SIGINT",()=>{stopping=true;console.log("Video thumbnail worker received SIGINT; finishing current job before shutdown");});
async function loop(){
 if(!ffmpegPath)throw new Error("ffmpeg-static binary is unavailable for this platform");
 await ensureTable();console.log("Oriant Photos video thumbnail worker started in continuous mode");
 let processed=0;
 while(!stopping){
  let job;
  try{console.log("Checking video preview queue");job=await claimJob();}
  catch(error){console.error("Thumbnail queue claim failed:",error?.stack||error);await sleep(5000);continue;}
  if(!job){console.log("Video preview queue is empty; sleeping");await sleep(15000);continue;}
  try{
   console.log("Claimed video preview job:",job.id,job.media_id);
   await processJob(job);processed++;
   console.log("Video thumbnail job completed; processed this run:",processed);
  }catch(error){
   console.error("Video thumbnail job failed:",job.media_id,error?.stack||error);
   const terminal=Number(job.attempts)>=4;
   await pool.query("UPDATE public.video_thumbnail_jobs SET status=$1,locked_at=NULL,last_error=$2,created_at=CASE WHEN $1='pending' THEN now() ELSE created_at END,updated_at=now() WHERE id=$3",
    [terminal?"failed":"pending",String(error?.message||error).slice(0,1000),job.id]).catch(()=>{});
   await sleep(2000);
  }
 }
 await pool.end().catch(()=>{});
 console.log("Video thumbnail worker stopped; processed:",processed);
}
loop().catch(error=>{console.error("Video thumbnail worker failed:",error);process.exit(1);});