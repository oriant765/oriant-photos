export default function handler(req,res) {
  res.setHeader("Cache-Control","no-store");
  res.status(200).json({
    ok:true,
    databaseConfigured:!!process.env.DATABASE_URL,
    authConfigured:!!(process.env.ORIANT_PHOTOS_PASSWORD && process.env.ORIANT_PHOTOS_PASSWORD.length >= 12),
    storageConfigured:!!(process.env.HF_S3_ACCESS_KEY_001 && process.env.HF_S3_SECRET_KEY_001 && process.env.HF_S3_ACCESS_KEY_002 && process.env.HF_S3_SECRET_KEY_002)
  });
}