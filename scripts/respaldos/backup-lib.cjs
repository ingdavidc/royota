const fs=require('fs'),path=require('path'),zlib=require('zlib'),crypto=require('crypto');
const dir=path.join(process.env.USERPROFILE,'.royota-backups');
const pass=()=>fs.readFileSync(path.join(dir,'.backup-key'),'utf8').trim();
function dec(f){const b=fs.readFileSync(path.join(dir,f));let o=14;const s=b.subarray(o,o+=16),i=b.subarray(o,o+=12),t=b.subarray(o,o+=16);const d=crypto.createDecipheriv('aes-256-gcm',crypto.scryptSync(pass(),s,32),i);d.setAuthTag(t);return JSON.parse(zlib.gunzipSync(Buffer.concat([d.update(b.subarray(o)),d.final()])));}
function enc(f,obj){const s=crypto.randomBytes(16),i=crypto.randomBytes(12),c=crypto.createCipheriv('aes-256-gcm',crypto.scryptSync(pass(),s,32),i);const ct=Buffer.concat([c.update(zlib.gzipSync(JSON.stringify(obj))),c.final()]);fs.writeFileSync(path.join(dir,f),Buffer.concat([Buffer.from('ROYOTA_ENC_V1\n'),s,i,c.getAuthTag(),ct]),{flag:'wx'});}
module.exports={fs,path,dir,dec,enc};
