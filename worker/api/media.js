import crypto from "node:crypto";
import { verifyToken } from "../lib/auth.js";
import pg from "pg";
const { Pool } = pg;
import {
  S3Client, PutObjectCommand, GetObjectCommand, DeleteObjectCommand, HeadObjectCommand
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";

const pool = globalThis.__oriantPhotosPool || new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false },
  max: 3,
  idleTimeoutMillis: 10000,
  connectionTimeoutMillis: 10000
});
globalThis.__oriantPhotosPool = pool;
const clients = new Map();

const send = (res, status, data) => res.status(status).json(data);
const safeName = (name) => String(name || "file").normalize("NFKC").replace(/[^\p{L}\p{N}._-]+/gu, "_").slice(0, 140) || "file";

function auth(req) {
 const token=String(req.headers.authorization||"").replace(/^Bearer\s+/i,"");
 return verifyToken(token,process.env.ORIANT_PHOTOS_PASSWORD);
}

function storageConfig(node) {
  const suffix = node.name === "Photos 001" ? "001" : "002";
  const accessKeyId = process.env["HF_S3_ACCESS_KEY_" + suffix];
  const secretAccessKey = process.env["HF_S3_SECRET_KEY_" + suffix];
  if (!accessKeyId || !secretAccessKey) {
    const error = new Error("Не настроены S3-ключи Hugging Face для " + node.name);
    error.status = 503;
    throw error;
  }
  const endpoint = "https://" + String(node.namespace).toLowerCase() + ".s3.hf.co";
  const key = suffix + ":" + accessKeyId;
  if (!clients.has(key)) clients.set(key, new S3Client({
    region: "us-east-1",
    endpoint,
    forcePathStyle: true,
    credentials: { accessKeyId, secretAccessKey },
    requestChecksumCalculation: "WHEN_REQUIRED",
    responseChecksumValidation: "WHEN_REQUIRED"
  }));
  return { client: clients.get(key), bucket: node.bucket_name };
}

async function getNode(db, nodeId) {
  const result = await db.query(
    "SELECT id, name, namespace, bucket_name FROM public.storage_nodes WHERE id=$1 AND enabled=true",
    [nodeId]
  );
  if (!result.rows[0]) throw Object.assign(new Error("Хранилище не найдено"), { status: 404 });
  return result.rows[0];
}

export default async function handler(req, res) {
  const origin = String(req.headers.origin || "");
  if (["https://localhost", "capacitor://localhost", "https://oriant-photos.vercel.app"].includes(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
  }
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type");
  res.setHeader("Cache-Control", "no-store");
  if (req.method === "OPTIONS") return res.status(204).end();
  if (!["GET", "POST"].includes(req.method)) return send(res, 405, { error: "Method not allowed" });
  try {
    const user = await auth(req);
    if (!user) return send(res, 401, { error: "Войдите в аккаунт, чтобы продолжить." });
    const db = pool;
    const action = String(req.query.action || req.body?.action || "");

    if (req.method === "GET") {
      const view = String(req.query.view || "all");
      const limit = Math.min(1000, Math.max(1, Number(req.query.limit) || 1000));
      const q = String(req.query.q || "").slice(0, 160);
      const type = String(req.query.type || "");
      const params = [user.id];
      await db.query(`CREATE TABLE IF NOT EXISTS public.drive_files (media_id uuid PRIMARY KEY REFERENCES public.media_items(id) ON DELETE CASCADE,owner_id text NOT NULL,folder_id uuid,created_at timestamptz NOT NULL DEFAULT now())`);
      let where = "owner_id=$1 AND status='ready' AND media_type IN ('image','video') AND NOT EXISTS (SELECT 1 FROM public.drive_files df WHERE df.media_id=media_items.id AND df.owner_id=$1)";
      if (view === "trash") where += " AND deleted_at IS NOT NULL";
      else {
        where += " AND deleted_at IS NULL";
        if (view === "favorites") where += " AND is_favorite=true";
        if (type === "image" || type === "video") { params.push(type); where += " AND media_type=$" + params.length; }
      }
      if (q) { params.push("%" + q.replace(/[\\%_]/g, "\\$&") + "%"); where += " AND original_name ILIKE $" + params.length; }
      const offset = Math.max(0, Number(req.query.offset) || 0);
      const countResult = await db.query(`SELECT COUNT(*)::int AS total FROM public.media_items WHERE ${where}`, params);
      const result = await db.query(
        `SELECT id, original_name, mime_type, media_type, file_size_bytes, capture_at, width, height, duration_seconds, camera_make, camera_model, is_favorite, deleted_at, thumbnail_key, storage_node_id, created_at, COALESCE(capture_at, created_at)::date AS sort_date
         FROM public.media_items WHERE ${where}
         ORDER BY COALESCE(capture_at, created_at) DESC, id DESC LIMIT ${limit + 1} OFFSET ${offset}`,
        params
      );
      let pageRows = result.rows.slice(0, limit);
      const overflow = result.rows[limit];
      if (overflow && pageRows.length) {
        const rawLastDate = pageRows[pageRows.length - 1].sort_date;
        const lastDate = rawLastDate instanceof Date ? rawLastDate.toISOString().slice(0, 10) : String(rawLastDate).slice(0, 10);
        const rawOverflowDate = overflow.sort_date;
        const overflowDate = rawOverflowDate instanceof Date ? rawOverflowDate.toISOString().slice(0, 10) : String(rawOverflowDate).slice(0, 10);
        if (overflowDate === lastDate) {
          const prefix = await db.query(
            `SELECT COUNT(*)::int AS count FROM (
               SELECT COALESCE(capture_at, created_at)::date AS sort_date
               FROM public.media_items WHERE ${where}
               ORDER BY COALESCE(capture_at, created_at) DESC, id DESC
               LIMIT $${params.length + 1}
             ) page_prefix WHERE sort_date=$${params.length + 2}`,
            [...params, offset + limit, lastDate]
          );
          const extra = await db.query(
            `SELECT id, original_name, mime_type, media_type, file_size_bytes, capture_at, width, height, duration_seconds, camera_make, camera_model, is_favorite, deleted_at, thumbnail_key, storage_node_id, created_at, COALESCE(capture_at, created_at)::date AS sort_date
             FROM public.media_items WHERE ${where} AND COALESCE(capture_at, created_at)::date=$${params.length + 1}
             ORDER BY COALESCE(capture_at, created_at) DESC, id DESC
             OFFSET $${params.length + 2}`,
            [...params, lastDate, Number(prefix.rows[0]?.count || limit)]
          );
          pageRows = [...pageRows, ...extra.rows];
        }
      }
      const dayCounts = await db.query(
        `SELECT COALESCE(capture_at, created_at)::date AS sort_date, COUNT(*)::int AS day_count
         FROM public.media_items WHERE ${where}
         GROUP BY COALESCE(capture_at, created_at)::date
         ORDER BY COALESCE(capture_at, created_at)::date DESC`,
        params
      );
      let pageCount = 0, pageFill = 0;
      for (const day of dayCounts.rows) {
        const dayCount = Number(day.day_count) || 0;
        if (!dayCount) continue;
        if (!pageFill || pageFill + dayCount > limit) {
          pageCount++;
          pageFill = dayCount;
        } else {
          pageFill += dayCount;
        }
      }
      pageCount = Math.max(1, pageCount);
      const nodePromises = new Map();
      const items = await Promise.all(pageRows.map(async row => {
        let thumbnailUrl = null;
        if (row.thumbnail_key && row.storage_node_id) {
          try {
            if (!nodePromises.has(row.storage_node_id)) nodePromises.set(row.storage_node_id, getNode(db,row.storage_node_id));
            const node = await nodePromises.get(row.storage_node_id);
            const { client, bucket } = storageConfig(node);
            thumbnailUrl = await getSignedUrl(client, new GetObjectCommand({
              Bucket: bucket,
              Key: row.thumbnail_key,
              ResponseContentType: "image/jpeg"
            }), { expiresIn: 21600 });
          } catch {}
        }
        return { ...row, thumbnail_url: thumbnailUrl };
      }));
      return send(res, 200, { items, total: countResult.rows[0]?.total || 0, pageCount, nextOffset: offset + items.length, hasMore: offset + items.length < Number(countResult.rows[0]?.total || 0) });
    }

    const body = req.body || {};
    if (["file-items","file-create-folder","file-add","file-remove","file-delete-folder","file-share","file-unshare"].includes(action)) {
      await db.query(`CREATE TABLE IF NOT EXISTS public.drive_folders (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(), owner_id text NOT NULL,
        parent_id uuid REFERENCES public.drive_folders(id) ON DELETE CASCADE,
        name text NOT NULL, created_at timestamptz NOT NULL DEFAULT now()
      )`);
      await db.query(`CREATE UNIQUE INDEX IF NOT EXISTS drive_folders_name_uidx
        ON public.drive_folders(owner_id,COALESCE(parent_id,'00000000-0000-0000-0000-000000000000'::uuid),lower(name))`);
      await db.query(`CREATE TABLE IF NOT EXISTS public.drive_files (
        media_id uuid PRIMARY KEY REFERENCES public.media_items(id) ON DELETE CASCADE,
        owner_id text NOT NULL,
        folder_id uuid REFERENCES public.drive_folders(id) ON DELETE SET NULL,
        share_token text UNIQUE,
        created_at timestamptz NOT NULL DEFAULT now()
      )`);
      await db.query("CREATE INDEX IF NOT EXISTS drive_files_folder_idx ON public.drive_files(owner_id,folder_id,created_at DESC)");
    }
    if (action === "file-items") {
      const folderId=body.folderId?String(body.folderId):null;
      if(folderId&&!/^[0-9a-f-]{36}$/i.test(folderId))return send(res,400,{error:"Некорректная папка."});
      let folder=null;
      if(folderId){const found=await db.query("SELECT id,name,parent_id FROM public.drive_folders WHERE id=$1 AND owner_id=$2",[folderId,user.id]);if(!found.rows[0])return send(res,404,{error:"Папка не найдена."});folder=found.rows[0];}
      const [folders,files]=await Promise.all([
        db.query("SELECT f.id,f.name,f.parent_id,f.created_at FROM public.drive_folders f WHERE f.owner_id=$1 AND f.parent_id IS NOT DISTINCT FROM $2::uuid ORDER BY lower(f.name)",[user.id,folderId]),
        db.query(`SELECT m.id,m.original_name,m.mime_type,m.media_type,m.file_size_bytes,m.created_at
          FROM public.drive_files d JOIN public.media_items m ON m.id=d.media_id
          WHERE d.owner_id=$1 AND d.folder_id IS NOT DISTINCT FROM $2::uuid AND m.owner_id=$1 AND m.status='ready' AND m.deleted_at IS NULL
          ORDER BY lower(m.original_name),m.created_at DESC`,[user.id,folderId])
      ]);
      return send(res,200,{folder,folders:folders.rows,items:files.rows,total:files.rowCount});
    }
    if (action === "file-create-folder") {
      const name=String(body.name||"").trim().normalize("NFC"),parentId=body.parentId?String(body.parentId):null;
      if(!name||name.length>80||/[\\/\\x00-\\x1f]/.test(name)||name==="."||name==="..")return send(res,400,{error:"Укажи корректное название папки (до 80 символов)."});
      if(parentId&&!/^[0-9a-f-]{36}$/i.test(parentId))return send(res,400,{error:"Некорректная родительская папка."});
      if(parentId){const parent=await db.query("SELECT id FROM public.drive_folders WHERE id=$1 AND owner_id=$2",[parentId,user.id]);if(!parent.rows[0])return send(res,404,{error:"Родительская папка не найдена."});}
      try{const created=await db.query("INSERT INTO public.drive_folders(owner_id,parent_id,name) VALUES($1,$2,$3) RETURNING id,name,parent_id,created_at",[user.id,parentId,name]);return send(res,200,{folder:created.rows[0]});}
      catch(error){if(error.code==="23505")return send(res,409,{error:"Папка с таким названием уже есть в этом месте."});throw error;}
    }
    if (action === "file-share") {
      const mediaId=String(body.mediaId||"");
      if(!/^[0-9a-f-]{36}$/i.test(mediaId))return send(res,400,{error:"Некорректный файл."});
      const file=await db.query("SELECT media_id FROM public.drive_files WHERE media_id=$1 AND owner_id=$2",[mediaId,user.id]);
      if(!file.rows[0])return send(res,404,{error:"Файл не найден в разделе «Файлы»."});
      await db.query("ALTER TABLE public.drive_files ADD COLUMN IF NOT EXISTS share_token text");
      const token=crypto.randomBytes(24).toString("hex");
      const result=await db.query("UPDATE public.drive_files SET share_token=COALESCE(share_token,$1) WHERE media_id=$2 AND owner_id=$3 RETURNING share_token",[token,mediaId,user.id]);
      const railwayDomain=String(process.env.RAILWAY_PUBLIC_DOMAIN||"media-worker-production-a57d6c87.up.railway.app");
       const publicApiBase=railwayDomain.startsWith("http")?railwayDomain:"https://"+railwayDomain;
       return send(res,200,{share_url:publicApiBase+"/api/public-download?token="+result.rows[0].share_token+"&id="+mediaId});
    }
    if (action === "file-unshare") {
      const mediaId=String(body.mediaId||"");
      await db.query("ALTER TABLE public.drive_files ADD COLUMN IF NOT EXISTS share_token text");
      const result=await db.query("UPDATE public.drive_files SET share_token=NULL WHERE media_id=$1 AND owner_id=$2 RETURNING media_id",[mediaId,user.id]);
      if(!result.rowCount)return send(res,404,{error:"Файл не найден."});
      return send(res,200,{ok:true});
    }

    if (action === "file-add") {
      const mediaId=String(body.mediaId||""),folderId=body.folderId?String(body.folderId):null;
      if(!/^[0-9a-f-]{36}$/i.test(mediaId)||(folderId&&!/^[0-9a-f-]{36}$/i.test(folderId)))return send(res,400,{error:"Некорректный файл или папка."});
      if(folderId){const folder=await db.query("SELECT id FROM public.drive_folders WHERE id=$1 AND owner_id=$2",[folderId,user.id]);if(!folder.rows[0])return send(res,404,{error:"Папка не найдена."});}
      const media=await db.query("SELECT id FROM public.media_items WHERE id=$1 AND owner_id=$2 AND status='ready' AND deleted_at IS NULL",[mediaId,user.id]);
      if(!media.rows[0])return send(res,404,{error:"Загруженный файл не найден."});
      await db.query("INSERT INTO public.drive_files(media_id,owner_id,folder_id) VALUES($1,$2,$3) ON CONFLICT(media_id) DO UPDATE SET folder_id=EXCLUDED.folder_id",[mediaId,user.id,folderId]);
      return send(res,200,{ok:true});
    }
    if (action === "file-remove") {
      const mediaId=String(body.mediaId||"");
      const result=await db.query("DELETE FROM public.drive_files WHERE media_id=$1 AND owner_id=$2 RETURNING media_id",[mediaId,user.id]);
      if(!result.rowCount)return send(res,404,{error:"Файл не найден в этом разделе."});
      return send(res,200,{ok:true});
    }
    if (action === "file-to-library") {
      const mediaId=String(body.mediaId||"");
      if(!/^[0-9a-f-]{36}$/i.test(mediaId))return send(res,400,{error:"Некорректный файл."});
      const media=await db.query("SELECT id,mime_type FROM public.media_items WHERE id=$1 AND owner_id=$2 AND status='ready' AND deleted_at IS NULL",[mediaId,user.id]);
      if(!media.rows[0])return send(res,404,{error:"Файл не найден."});
      const mime=String(media.rows[0].mime_type||"").toLowerCase();
      const mediaType=mime.startsWith("image/")?"image":mime.startsWith("video/")?"video":null;
      if(!mediaType)return send(res,400,{error:"В медиатеку можно переместить только фото и видео."});
      await db.query("DELETE FROM public.drive_files WHERE media_id=$1 AND owner_id=$2",[mediaId,user.id]);
      await db.query("UPDATE public.media_items SET media_type=$1,updated_at=now() WHERE id=$2 AND owner_id=$3",[mediaType,mediaId,user.id]);
      return send(res,200,{ok:true,mediaType});
    }
    if (action === "file-delete-folder") {
      const folderId=String(body.folderId||"");
      if(!/^[0-9a-f-]{36}$/i.test(folderId))return send(res,400,{error:"Некорректная папка."});
      const result=await db.query("DELETE FROM public.drive_folders WHERE id=$1 AND owner_id=$2 RETURNING id",[folderId,user.id]);
      if(!result.rowCount)return send(res,404,{error:"Папка не найдена."});
      return send(res,200,{ok:true});
    }
    if (action === "folders") {
      const result = await db.query(
        `SELECT f.id,f.name,f.share_token,f.created_at,COUNT(fi.media_id)::int AS file_count
         FROM public.media_folders f LEFT JOIN public.media_folder_items fi ON fi.folder_id=f.id
         WHERE f.owner_id=$1 GROUP BY f.id ORDER BY f.created_at DESC`,
        [user.id]
      );
      return send(res,200,{folders:result.rows.map(row=>({...row,shared:!!row.share_token,share_url:row.share_token?"https://oriant-photos.vercel.app/?share="+row.share_token:null}))});
    }

    if (action === "create-folder") {
      const name=String(body.name||"").trim().slice(0,80);
      if(!name)return send(res,400,{error:"Укажи название папки."});
      const result=await db.query("INSERT INTO public.media_folders(owner_id,name) VALUES($1,$2) RETURNING id,name,share_token,created_at",[user.id,name]);
      return send(res,200,{folder:result.rows[0]});
    }

    if (action === "folder-items") {
      const folderId=String(body.folderId||"");
      if(!/^[0-9a-f-]{36}$/i.test(folderId))return send(res,400,{error:"Некорректная папка."});
      const folder=await db.query("SELECT id,name,share_token FROM public.media_folders WHERE id=$1 AND owner_id=$2",[folderId,user.id]);
      if(!folder.rows[0])return send(res,404,{error:"Папка не найдена."});
      const result=await db.query(
        `SELECT m.id,m.original_name,m.mime_type,m.media_type,m.file_size_bytes,m.capture_at,m.width,m.height,m.duration_seconds,m.is_favorite,m.thumbnail_key,m.storage_node_id,m.created_at
         FROM public.media_folder_items fi JOIN public.media_items m ON m.id=fi.media_id
         WHERE fi.folder_id=$1 AND fi.owner_id=$2::uuid AND m.owner_id=$2::text AND m.deleted_at IS NULL AND m.status='ready'
         ORDER BY COALESCE(m.capture_at,m.created_at) DESC,m.id DESC`,
        [folderId,user.id]
      );
      const nodePromises=new Map();
      const items=await Promise.all(result.rows.map(async row=>{
        let thumbnailUrl=null;
        if(row.thumbnail_key&&row.storage_node_id){
          try{
            if(!nodePromises.has(row.storage_node_id))nodePromises.set(row.storage_node_id,getNode(db,row.storage_node_id));
            const node=await nodePromises.get(row.storage_node_id),{client,bucket}=storageConfig(node);
            thumbnailUrl=await getSignedUrl(client,new GetObjectCommand({Bucket:bucket,Key:row.thumbnail_key,ResponseContentType:"image/jpeg"}),{expiresIn:21600});
          }catch{}
        }
        return {...row,thumbnail_url:thumbnailUrl};
      }));
      return send(res,200,{folder:folder.rows[0],items,total:items.length});
    }

    if (action === "folder-add") {
      const folderId=String(body.folderId||""),ids=Array.isArray(body.mediaIds)?[...new Set(body.mediaIds.map(String))].slice(0,1000):[];
      if(!/^[0-9a-f-]{36}$/i.test(folderId)||!ids.length||ids.some(id=>!/^[0-9a-f-]{36}$/i.test(id)))return send(res,400,{error:"Выбери папку и файлы."});
      const folder=await db.query("SELECT id FROM public.media_folders WHERE id=$1 AND owner_id=$2",[folderId,user.id]);
      if(!folder.rows[0])return send(res,404,{error:"Папка не найдена."});
      const result=await db.query(
        `INSERT INTO public.media_folder_items(folder_id,media_id,owner_id)
         SELECT $1,m.id,$3::uuid FROM public.media_items m WHERE m.id=ANY($2::uuid[]) AND m.owner_id=$3::text AND m.deleted_at IS NULL AND m.status='ready'
         ON CONFLICT(folder_id,media_id) DO NOTHING RETURNING media_id`,
        [folderId,ids,user.id]
      );
      return send(res,200,{ok:true,added:result.rowCount});
    }

    if (action === "folder-remove") {
      const folderId=String(body.folderId||""),mediaId=String(body.mediaId||"");
      const result=await db.query("DELETE FROM public.media_folder_items WHERE folder_id=$1 AND media_id=$2 AND owner_id=$3 RETURNING media_id",[folderId,mediaId,user.id]);
      if(!result.rowCount)return send(res,404,{error:"Файл не найден в этой папке."});
      return send(res,200,{ok:true});
    }

    if (action === "folder-share") {
      const folderId=String(body.folderId||"");
      const token=crypto.randomBytes(24).toString("hex");
      const result=await db.query(
        "UPDATE public.media_folders SET share_token=COALESCE(share_token,$1),updated_at=now() WHERE id=$2 AND owner_id=$3 RETURNING share_token",
        [token,folderId,user.id]
      );
      if(!result.rows[0])return send(res,404,{error:"Папка не найдена."});
      return send(res,200,{share_url:"https://oriant-photos.vercel.app/?share="+result.rows[0].share_token});
    }

    if (action === "folder-unshare") {
      const result=await db.query("UPDATE public.media_folders SET share_token=NULL,updated_at=now() WHERE id=$1 AND owner_id=$2 RETURNING id",[body.folderId,user.id]);
      if(!result.rowCount)return send(res,404,{error:"Папка не найдена."});
      return send(res,200,{ok:true});
    }

    if (action === "folder-delete") {
      const result=await db.query("DELETE FROM public.media_folders WHERE id=$1 AND owner_id=$2 RETURNING id",[body.folderId,user.id]);
      if(!result.rowCount)return send(res,404,{error:"Папка не найдена."});
      return send(res,200,{ok:true});
    }

    if (action === "check-duplicates") {
      const names = Array.isArray(body.fileNames) ? [...new Set(body.fileNames.map(name => safeName(name).toLowerCase()))].slice(0,500) : [];
      if (!names.length) return send(res,200,{duplicates:[]});
      const result = await db.query(
        "SELECT lower(original_name) AS name FROM public.media_items WHERE owner_id=$1 AND deleted_at IS NULL AND status='ready' AND lower(original_name)=ANY($2::text[])",
        [user.id,names]
      );
      return send(res,200,{duplicates:result.rows.map(row=>row.name)});
    }

    if (action === "upload-url") {
      const fileName = safeName(body.fileName);
      const size = Number(body.size);
      const mimeType = String(body.mimeType || "application/octet-stream");
      const purpose = body.purpose === "thumbnail" ? "thumbnail" : "original";
      if (!Number.isFinite(size) || size <= 0 || size > 5 * 1024 ** 3) return send(res, 400, { error: "Размер файла должен быть от 1 байта до 5 ГБ." });
      if (purpose === "thumbnail") {
        const media = await db.query(
          "SELECT id, owner_id, storage_node_id FROM public.media_items WHERE id=$1 AND owner_id=$2 AND deleted_at IS NULL",
          [body.mediaId, user.id]
        );
        if (!media.rows[0]) return send(res, 404, { error: "Файл не найден." });
        const node = await getNode(db, media.rows[0].storage_node_id);
        const { client, bucket } = storageConfig(node);
        const key = "thumbnails/" + user.id + "/" + media.rows[0].id + ".jpg";
        const command = new PutObjectCommand({ Bucket: bucket, Key: key, ContentType: "image/jpeg" });
        const uploadUrl = await getSignedUrl(client, command, { expiresIn: 600 });
        return send(res, 200, { uploadUrl, key, mediaId: media.rows[0].id, purpose });
      }
      const mediaId = crypto.randomUUID();
      const captureAt = body.captureAt ? new Date(body.captureAt) : null;
      const validCapture = captureAt && !Number.isNaN(captureAt.getTime()) ? captureAt.toISOString() : null;
      const key = user.id + "/" + new Date().getUTCFullYear() + "/" + mediaId + "-" + fileName;
      const allocator = await db.connect();
      let node;
      try {
        await allocator.query("BEGIN");
        await allocator.query("SELECT pg_advisory_xact_lock(741963852)");
        const nodes = await allocator.query(
          `SELECT n.id,n.name,n.namespace,n.bucket_name,
             (COALESCE(SUM(m.file_size_bytes),0)+COALESCE(SUM(m.preview_size_bytes),0))::bigint AS used_bytes,
             ((COALESCE(SUM(m.file_size_bytes),0)+COALESCE(SUM(m.preview_size_bytes),0))::numeric /
               (100::numeric * 1024 * 1024 * 1024)) AS fill_ratio
           FROM public.storage_nodes n
           LEFT JOIN public.media_items m ON m.storage_node_id=n.id AND m.deleted_at IS NULL
           WHERE n.enabled=true GROUP BY n.id
           ORDER BY fill_ratio ASC,n.priority ASC LIMIT 1`
        );
        node = nodes.rows[0];
        if (!node) {
          await allocator.query("ROLLBACK");
          return send(res, 503, { error: "Нет доступных хранилищ." });
        }
        await allocator.query(
          `INSERT INTO public.media_items
           (id,owner_id,original_name,mime_type,media_type,file_size_bytes,storage_node_id,object_key,capture_at,width,height,duration_seconds,camera_make,camera_model,status)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,'uploading')`,
          [mediaId,user.id,fileName,mimeType,mimeType.startsWith("image/") ? "image" : mimeType.startsWith("video/") ? "video" : "other",size,node.id,key,validCapture,body.width || null,body.height || null,body.duration || null,body.cameraMake || null,body.cameraModel || null]
        );
        await allocator.query("COMMIT");
      } catch (error) {
        await allocator.query("ROLLBACK").catch(() => {});
        throw error;
      } finally {
        allocator.release();
      }
      const { client, bucket } = storageConfig(node);
      const uploadUrl = await getSignedUrl(client, new PutObjectCommand({ Bucket: bucket, Key: key, ContentType: mimeType }), { expiresIn: 900 });
      return send(res, 200, { uploadUrl, mediaId, key, storage: node.name });
    }

    if (action === "cancel-upload") {
      const result = await db.query(
        "SELECT id,storage_node_id,object_key FROM public.media_items WHERE id=$1 AND owner_id=$2 AND status='uploading'",
        [body.mediaId,user.id]
      );
      const row = result.rows[0];
      if (!row) return send(res,404,{error:"Загрузка не найдена."});
      const node = await getNode(db,row.storage_node_id);
      const {client,bucket} = storageConfig(node);
      await client.send(new DeleteObjectCommand({Bucket:bucket,Key:row.object_key}));
      await db.query("DELETE FROM public.media_items WHERE id=$1 AND owner_id=$2",[body.mediaId,user.id]);
      return send(res,200,{ok:true});
    }

    if (action === "upload-complete") {
      if (body.purpose === "thumbnail") {
        const media = await db.query(
          "SELECT id,storage_node_id FROM public.media_items WHERE id=$1 AND owner_id=$2 AND deleted_at IS NULL",
          [body.mediaId,user.id]
        );
        if (!media.rows[0]) return send(res, 404, { error: "Файл не найден." });
        const node = await getNode(db, media.rows[0].storage_node_id);
        const { client, bucket } = storageConfig(node);
        const key = "thumbnails/" + user.id + "/" + media.rows[0].id + ".jpg";
        await client.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
        await db.query("UPDATE public.media_items SET thumbnail_key=$1,updated_at=now() WHERE id=$2 AND owner_id=$3", [key,body.mediaId,user.id]);
        return send(res, 200, { ok: true });
      }
      const media = await db.query(
        "SELECT id,storage_node_id,object_key FROM public.media_items WHERE id=$1 AND owner_id=$2 AND deleted_at IS NULL",
        [body.mediaId,user.id]
      );
      if (!media.rows[0]) return send(res, 404, { error: "Файл не найден." });
      const node = await getNode(db, media.rows[0].storage_node_id);
      const { client, bucket } = storageConfig(node);
      const head = await client.send(new HeadObjectCommand({ Bucket: bucket, Key: media.rows[0].object_key }));
      await db.query(
        "UPDATE public.media_items SET status='ready',file_size_bytes=$1,updated_at=now() WHERE id=$2 AND owner_id=$3",
        [head.ContentLength || 0,body.mediaId,user.id]
      );
      return send(res, 200, { ok: true });
    }

    if (action === "preview") {
      const media = await db.query("SELECT id,storage_node_id,object_key,preview_key,original_name,mime_type,media_type FROM public.media_items WHERE id=$1 AND owner_id=$2 AND deleted_at IS NULL", [body.mediaId,user.id]);
      if (!media.rows[0]) return send(res, 404, { error: "Файл не найден." });
      const row = media.rows[0];
      if (row.media_type === "video" && !row.preview_key) {
        await db.query(`CREATE TABLE IF NOT EXISTS public.video_thumbnail_jobs (
          id uuid PRIMARY KEY, owner_id uuid NOT NULL, media_id uuid NOT NULL UNIQUE,
          storage_node_id uuid NOT NULL, object_key text NOT NULL, duration_seconds double precision,
          status text NOT NULL DEFAULT 'pending', attempts integer NOT NULL DEFAULT 0,
          locked_at timestamptz, last_error text, created_at timestamptz NOT NULL DEFAULT now(),
          updated_at timestamptz NOT NULL DEFAULT now()
        )`);
        await db.query("CREATE INDEX IF NOT EXISTS video_thumbnail_jobs_queue_idx ON public.video_thumbnail_jobs(status,created_at)");
        const job = await db.query("SELECT id,status,attempts FROM public.video_thumbnail_jobs WHERE media_id=$1",[row.id]);
        if (!job.rows[0]) {
          await db.query("INSERT INTO public.video_thumbnail_jobs(id,owner_id,media_id,storage_node_id,object_key,duration_seconds,created_at) VALUES($1,$2,$3,$4,$5,$6,to_timestamp(0)) ON CONFLICT(media_id) DO NOTHING",
            [crypto.randomUUID(),user.id,row.id,row.storage_node_id,row.object_key,row.duration_seconds||null]);
        } else if (job.rows[0].status === "failed" && Number(job.rows[0].attempts) >= 4) {
          return send(res,422,{error:"Не удалось подготовить предпросмотр: исходный видеофайл повреждён или не читается. Оригинал можно скачать отдельно."});
        } else if (job.rows[0].status === "failed" || job.rows[0].status === "done") {
          await db.query("UPDATE public.video_thumbnail_jobs SET status='pending',attempts=0,locked_at=NULL,last_error=NULL,created_at=to_timestamp(0),updated_at=now() WHERE id=$1",[job.rows[0].id]);
        } else if (job.rows[0].status === "pending") {
          await db.query("UPDATE public.video_thumbnail_jobs SET created_at=to_timestamp(0),updated_at=now() WHERE id=$1",[job.rows[0].id]);
        }
        return send(res,202,{processing:true});
      }
      if (row.media_type === "video") {
        const node = await getNode(db, row.storage_node_id);
        const { client, bucket } = storageConfig(node);
        const url = await getSignedUrl(client, new GetObjectCommand({
          Bucket: bucket,
          Key: row.preview_key || row.object_key,
          ResponseContentType: "video/mp4",
          ResponseContentDisposition: "inline"
        }), { expiresIn: 21600 });
        return send(res,200,{url});
      }
      const node = await getNode(db, row.storage_node_id);
      const { client, bucket } = storageConfig(node);
      const url = await getSignedUrl(client, new GetObjectCommand({
        Bucket: bucket,
        Key: row.object_key,
        ResponseContentType: row.mime_type || "application/octet-stream",
        ResponseContentDisposition: "inline"
      }), { expiresIn: 21600 });
      return send(res,200,{url});
    }

    if (action === "download") {
      const media = await db.query(
        "SELECT id,storage_node_id,object_key,original_name,mime_type FROM public.media_items WHERE id=$1 AND owner_id=$2 AND deleted_at IS NULL",
        [body.mediaId,user.id]
      );
      if (!media.rows[0]) return send(res, 404, { error: "Файл не найден." });
      const row = media.rows[0];
      const node = await getNode(db, row.storage_node_id);
      const { client, bucket } = storageConfig(node);
      const dispositionName = safeName(row.original_name);
      const url = await getSignedUrl(client, new GetObjectCommand({
        Bucket: bucket,
        Key: row.object_key,
        ResponseContentType: row.mime_type || "application/octet-stream",
        ResponseContentDisposition: "attachment; filename*=UTF-8''" + encodeURIComponent(dispositionName)
      }), { expiresIn: 21600 });
      return send(res,200,{url, fileName:row.original_name});
    }

    if (action === "rename-file") {
      const mediaId=String(body.mediaId||"");
      const originalName=String(body.originalName||"").trim().normalize("NFC");
      if(!/^[0-9a-f-]{36}$/i.test(mediaId))return send(res,400,{error:"Некорректный файл."});
      if(!originalName||originalName.length>240||originalName.includes("/")||originalName.includes("\\")||/[\x00-\x1F\x7F]/.test(originalName)||originalName==="."||originalName==="..")return send(res,400,{error:"Укажи корректное имя файла (до 240 символов)."});
      const result=await db.query("UPDATE public.media_items SET original_name=$1,updated_at=now() WHERE id=$2 AND owner_id=$3 AND deleted_at IS NULL RETURNING id,original_name",[originalName,mediaId,user.id]);
      if(!result.rows[0])return send(res,404,{error:"Файл не найден."});
      return send(res,200,{ok:true,...result.rows[0]});
    }

    if (action === "bulk-move-date") {
      const ids = Array.isArray(body.mediaIds) ? [...new Set(body.mediaIds.map(String))].slice(0,1000) : [];
      const captureAt = new Date(body.captureAt);
      if (!ids.length || ids.some(id => !/^[0-9a-f-]{36}$/i.test(id))) return send(res,400,{error:"Некорректный список файлов."});
      if (!body.captureAt || Number.isNaN(captureAt.getTime())) return send(res,400,{error:"Укажи корректную дату."});
      const result = await db.query(
        "UPDATE public.media_items SET capture_at=$1,updated_at=now() WHERE id=ANY($2::uuid[]) AND owner_id=$3 AND deleted_at IS NULL RETURNING id",
        [captureAt.toISOString(),ids,user.id]
      );
      return send(res,200,{ok:true,updated:result.rowCount});
    }

    if (action === "favorite" || action === "trash" || action === "bulk-favorite" || action === "bulk-trash") {
      const ids = Array.isArray(body.mediaIds) ? [...new Set(body.mediaIds.map(String))].slice(0,1000) : [String(body.mediaId || "")];
      if (!ids.length || ids.some(id => !/^[0-9a-f-]{36}$/i.test(id))) return send(res,400,{error:"Некорректный список файлов."});
      if (action === "bulk-favorite") {
        const result = await db.query("UPDATE public.media_items SET is_favorite=true,updated_at=now() WHERE id=ANY($1::uuid[]) AND owner_id=$2 AND deleted_at IS NULL RETURNING id",[ids,user.id]);
        return send(res,200,{ok:true,updated:result.rowCount});
      }
      if (action === "bulk-trash") {
        const result = await db.query("UPDATE public.media_items SET deleted_at=now(),updated_at=now() WHERE id=ANY($1::uuid[]) AND owner_id=$2 AND deleted_at IS NULL RETURNING id",[ids,user.id]);
        return send(res,200,{ok:true,updated:result.rowCount});
      }
    }

    if (action === "favorite") {
      const result = await db.query(
        "UPDATE public.media_items SET is_favorite=$1,updated_at=now() WHERE id=$2 AND owner_id=$3 AND deleted_at IS NULL RETURNING id,is_favorite",
        [!!body.value,body.mediaId,user.id]
      );
      if (!result.rows[0]) return send(res,404,{error:"Файл не найден."});
      return send(res,200,{ok:true,is_favorite:result.rows[0].is_favorite});
    }

    if (action === "trash" || action === "restore") {
      const result = action === "trash"
        ? await db.query("UPDATE public.media_items SET deleted_at=now(),updated_at=now() WHERE id=$1 AND owner_id=$2 AND deleted_at IS NULL RETURNING id",[body.mediaId,user.id])
        : await db.query("UPDATE public.media_items SET deleted_at=NULL,updated_at=now() WHERE id=$1 AND owner_id=$2 AND deleted_at IS NOT NULL RETURNING id",[body.mediaId,user.id]);
      if (!result.rows[0]) return send(res,404,{error:"Файл не найден."});
      return send(res,200,{ok:true});
    }

    if (action === "delete-permanently" || action === "bulk-delete-permanently") {
      const ids = action === "bulk-delete-permanently"
        ? [...new Set((Array.isArray(body.mediaIds) ? body.mediaIds : []).map(String))].slice(0,1000)
        : [String(body.mediaId || "")];
      if (!ids.length || ids.some(id => !/^[0-9a-f-]{36}$/i.test(id))) return send(res,400,{error:"Некорректный список файлов."});
      const result = await db.query(
        "SELECT id,storage_node_id,object_key,thumbnail_key,preview_key FROM public.media_items WHERE id=ANY($1::uuid[]) AND owner_id=$2 AND deleted_at IS NOT NULL",
        [ids,user.id]
      );
      let deleted=0;
      for (const row of result.rows) {
        const node=await getNode(db,row.storage_node_id);
        const {client,bucket}=storageConfig(node);
        await client.send(new DeleteObjectCommand({Bucket:bucket,Key:row.object_key}));
        if (row.thumbnail_key) await client.send(new DeleteObjectCommand({Bucket:bucket,Key:row.thumbnail_key}));
        if (row.preview_key) await client.send(new DeleteObjectCommand({Bucket:bucket,Key:row.preview_key}));
        await db.query("DELETE FROM public.media_items WHERE id=$1 AND owner_id=$2",[row.id,user.id]);
        deleted++;
      }
      return send(res,200,{ok:true,deleted});
    }

    if (action === "stats") {
      await db.query(`CREATE TABLE IF NOT EXISTS public.drive_files (media_id uuid PRIMARY KEY REFERENCES public.media_items(id) ON DELETE CASCADE,owner_id text NOT NULL,folder_id uuid,created_at timestamptz NOT NULL DEFAULT now())`);
      const result = await db.query(
        `SELECT n.name,
         (COALESCE(SUM(m.file_size_bytes) FILTER (WHERE m.deleted_at IS NULL),0)+COALESCE(SUM(m.preview_size_bytes) FILTER (WHERE m.deleted_at IS NULL),0))::bigint AS used_bytes,
         (100::bigint * 1024 * 1024 * 1024) AS capacity_bytes,
         GREATEST(0::bigint,(100::bigint * 1024 * 1024 * 1024)-(COALESCE(SUM(m.file_size_bytes) FILTER (WHERE m.deleted_at IS NULL),0)+COALESCE(SUM(m.preview_size_bytes) FILTER (WHERE m.deleted_at IS NULL),0)))::bigint AS remaining_bytes,
         COUNT(m.id) FILTER (WHERE m.deleted_at IS NULL AND m.status='ready')::int AS file_count
         FROM public.storage_nodes n LEFT JOIN public.media_items m ON m.storage_node_id=n.id AND m.owner_id=$1
         GROUP BY n.id ORDER BY n.priority`,
        [user.id]
      );
      const totals = await db.query(
        `SELECT COUNT(*) FILTER (WHERE m.deleted_at IS NULL AND m.status='ready' AND d.media_id IS NULL)::int AS total_files,
         COALESCE(SUM(m.file_size_bytes) FILTER (WHERE m.deleted_at IS NULL AND m.status='ready'),0)::bigint AS original_bytes,
         COALESCE(SUM(m.preview_size_bytes) FILTER (WHERE m.deleted_at IS NULL AND m.status='ready'),0)::bigint AS preview_bytes,
         (COALESCE(SUM(m.file_size_bytes) FILTER (WHERE m.deleted_at IS NULL),0)+COALESCE(SUM(m.preview_size_bytes) FILTER (WHERE m.deleted_at IS NULL),0))::bigint AS total_bytes,
         (COALESCE(SUM(m.file_size_bytes) FILTER (WHERE m.deleted_at IS NULL AND d.media_id IS NOT NULL),0)+COALESCE(SUM(m.preview_size_bytes) FILTER (WHERE m.deleted_at IS NULL AND d.media_id IS NOT NULL),0))::bigint AS drive_bytes,
         (COALESCE(SUM(m.file_size_bytes) FILTER (WHERE m.deleted_at IS NULL AND d.media_id IS NULL),0)+COALESCE(SUM(m.preview_size_bytes) FILTER (WHERE m.deleted_at IS NULL AND d.media_id IS NULL),0))::bigint AS library_bytes
         FROM public.media_items m LEFT JOIN public.drive_files d ON d.media_id=m.id AND d.owner_id=$1 WHERE m.owner_id=$1`,
        [user.id]
      );
      return send(res,200,{storages:result.rows,totals:totals.rows[0]});
    }

    return send(res,400,{error:"Неизвестное действие."});
  } catch (error) {
    console.error("Oriant Photos API:",error);
    return send(res,error.status || 500,{error:error.status ? error.message : "Внутренняя ошибка сервера. Проверьте настройки API."});
  }
}
