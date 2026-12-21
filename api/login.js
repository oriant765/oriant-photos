import crypto from "node:crypto";
import { issueToken } from "../lib/auth.js";
export default function handler(req,res){
 res.setHeader("Cache-Control","no-store");
 if(req.method!=="POST")return res.status(405).json({error:"Method not allowed"});
 const secret=process.env.ORIANT_PHOTOS_PASSWORD;
 if(!secret||secret.length<12)return res.status(503).json({error:"Пароль ещё не настроен: добавьте ORIANT_PHOTOS_PASSWORD в секреты Vercel (минимум 12 символов)."});
 const supplied=String(req.body?.password||"");
 const a=crypto.createHash("sha256").update(supplied).digest(),b=crypto.createHash("sha256").update(secret).digest();
 if(!crypto.timingSafeEqual(a,b))return res.status(401).json({error:"Неверный пароль."});
 return res.status(200).json({token:issueToken(secret)});
}