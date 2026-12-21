import crypto from "node:crypto";
export const APP_USER_ID="00000000-0000-4000-8000-000000000001";
const sign=(input,secret)=>crypto.createHmac("sha256",secret).update(input).digest();
export function issueToken(secret){
 const payload=Buffer.from(JSON.stringify({sub:APP_USER_ID,exp:Math.floor(Date.now()/1000)+30*86400})).toString("base64url");
 const input="v1."+payload;return input+"."+sign(input,secret).toString("base64url");
}
export function verifyToken(token,secret){
 if(!secret||typeof token!=="string")return null;
 const p=token.split(".");if(p.length!==3||p[0]!=="v1")return null;
 try{const input=p[0]+"."+p[1],expected=sign(input,secret),given=Buffer.from(p[2],"base64url");
 if(given.length!==expected.length||!crypto.timingSafeEqual(given,expected))return null;
 const data=JSON.parse(Buffer.from(p[1],"base64url").toString("utf8"));
 if(data.sub!==APP_USER_ID||!Number.isFinite(data.exp)||data.exp<=Math.floor(Date.now()/1000))return null;
 return {id:APP_USER_ID,email:"Oriant"};}catch{return null;}
}