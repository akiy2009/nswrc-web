const {encrypt,decryptRow}=require("./_lib/pii");
const {authenticateAdmin,consumeRateLimit,audit}=require("./_lib/admin-security");
const base=()=>process.env.SUPABASE_URL?.replace(/\/$/,"");
const allowedOrigins=()=>((process.env.ALLOWED_ORIGINS||"https://akiy2009.github.io,https://nswrc-membership.vercel.app,https://www.nswrc.jp,https://nswrc.jp").split(",").map(x=>x.trim().replace(/\/$/,"")).filter(Boolean));
function send(res,status,data){res.status(status).setHeader("Content-Type","application/json; charset=utf-8").setHeader("Cache-Control","no-store").json(data);}
function cors(req,res){
 const origin=req.headers.origin;
 const allowed=allowedOrigins();
 if(origin&&!allowed.includes(origin.replace(/\/$/,"")))return false;
 if(origin)res.setHeader("Access-Control-Allow-Origin",origin);
 res.setHeader("Vary","Origin");
 res.setHeader("Access-Control-Allow-Methods","GET, PATCH, OPTIONS");
 res.setHeader("Access-Control-Allow-Headers","Authorization, Content-Type");
 res.setHeader("Access-Control-Max-Age","600");
 return true;
}
function safeApplication(row){if(!row)return row;const out=decryptRow(row,["full_name","full_name_kana"]);delete out.radio_license_number;return out;}
const serviceKey=()=>process.env.SUPABASE_SECRET_KEY||process.env.SUPABASE_SERVICE_ROLE_KEY||"";
const serviceHeaders=()=>{
 const key=serviceKey();
 const headers={apikey:key,"Content-Type":"application/json"};
 // sb_secret_* is an opaque API key, not a JWT. Do not send it as a Bearer token.
 if(!key.startsWith("sb_secret_"))headers.Authorization="Bearer "+key;
 return headers;
};
module.exports=async function handler(req,res){
 if(!cors(req,res))return send(res,403,{error:"この送信元からのアクセスは許可されていません。"});
 if(req.method==="OPTIONS")return res.status(204).end();
 if(req.method==="PATCH"){const raw=typeof req.body==="string"?req.body:JSON.stringify(req.body||{});if(raw.length>8000)return send(res,413,{error:"入力内容が大きすぎます。"});}
 if(!["GET","PATCH"].includes(req.method)){
  res.setHeader("Allow","GET, PATCH, OPTIONS");
  return send(res,405,{error:"Method not allowed"});
 }
 if(!base()||!process.env.SUPABASE_ANON_KEY||!serviceKey()){
  return send(res,503,{error:"管理APIのサーバー設定が完了していません。"});
 }
 try{
  const auth=await authenticateAdmin(req);
  if(!auth)return send(res,401,{error:"管理者としてログインし直してください。"});
  const user=auth.user;
  if(!await consumeRateLimit("admin-applications:"+user.id,120,60))return send(res,429,{error:"操作回数が上限に達しました。しばらくしてから再試行してください。"});
  const headers=serviceHeaders();
  if(req.method==="GET"){
   const [appsRes,auditRes]=await Promise.all([
    fetch(base()+"/rest/v1/membership_applications?select=id,application_type,full_name,full_name_kana,email,email_opt_in,affiliation,grade,callsign,radio_license_status,radio_license_class,region,interests,message,admin_note,status,approval_notice_sent_at,created_at,updated_at&order=created_at.desc&limit=200",{headers}),
    fetch(base()+"/rest/v1/membership_admin_audit?select=id,application_id,actor_email,action,old_status,new_status,created_at&order=created_at.desc&limit=100",{headers})
   ]);
   const apps=await appsRes.json().catch(()=>[]);
   const auditRows=await auditRes.json().catch(()=>[]);
   if(!appsRes.ok){
    console.error("Admin applications read failed",appsRes.status);
    return send(res,502,{error:"申込一覧を取得できません。データベース設定と最新マイグレーションを確認してください。"});
   }
   const auditOk=await audit(req,user,"applications.list.view","applications",null,{count:Array.isArray(apps)?apps.length:0});
   if(!auditOk)return send(res,503,{error:"閲覧履歴を記録できないため、申込情報を表示できません。"});
   return send(res,200,{applications:Array.isArray(apps)?apps.map(safeApplication):apps,activities:auditRes.ok?auditRows:[],audit_available:auditRes.ok});
  }
  const id=String(req.body?.id||"");
  const status=req.body?.status;
  const hasStatus=typeof status==="string";
  const hasNote=Object.prototype.hasOwnProperty.call(req.body||{},"admin_note");
  const hasApprovalNotice=Object.prototype.hasOwnProperty.call(req.body||{},"approval_notice_sent_at");
  const note=hasNote?String(req.body.admin_note??"").trim():"";
  const noticeAt=hasApprovalNotice?String(req.body.approval_notice_sent_at||""):"";
  if(!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id)||(!hasStatus&&!hasNote&&!hasApprovalNotice)||(hasStatus&&!["pending","reviewing","approved","rejected","withdrawn"].includes(status))||(hasNote&&(typeof req.body.admin_note!=="string"||note.length>2000))||(hasApprovalNotice&&(!Number.isFinite(Date.parse(noticeAt))))){
   return send(res,400,{error:"更新内容が不正です。"});
  }
  const existingRes=await fetch(base()+"/rest/v1/membership_applications?id=eq."+encodeURIComponent(id)+"&select=id,status,admin_note,approval_notice_sent_at,full_name,full_name_kana,email,affiliation,grade,callsign,radio_license_status,radio_license_class,radio_license_number,region,email_opt_in,created_at",{headers});
  const existingRows=await existingRes.json().catch(()=>[]);
  if(!existingRes.ok||!existingRows.length)return send(res,404,{error:"対象の申込が見つかりません。"});
  const before=decryptRow(existingRows[0]),patch={updated_at:new Date().toISOString()};
  const auditOk=await audit(req,user,"application.update.requested","application",id,{requested_status:hasStatus?status:null,note_changed:hasNote,approval_notice_changed:hasApprovalNotice});
  if(!auditOk)return send(res,503,{error:"操作履歴を記録できないため、変更を受け付けられません。"});
  if(hasStatus){patch.status=status;if(before.status!==status)patch.approval_notice_sent_at=null;}
  if(hasNote)patch.admin_note=note;
  if(hasApprovalNotice){if(before.status!=="approved")return send(res,409,{error:"承認通知は承認済みの申込にのみ記録できます。"});patch.approval_notice_sent_at=noticeAt;}
  if((!hasStatus||before.status===status)&&(!hasNote||(before.admin_note||"")===note)&&(!hasApprovalNotice||before.approval_notice_sent_at===noticeAt)){
   return send(res,200,{application:before,audit_warning:false});
  }
  const updateRes=await fetch(base()+"/rest/v1/membership_applications?id=eq."+encodeURIComponent(id),{
   method:"PATCH",
   headers:{...headers,Prefer:"return=representation"},
   body:JSON.stringify(patch)
  });
  const updatedRows=await updateRes.json().catch(()=>[]);
  if(!updateRes.ok){
   console.error("Admin application update failed",updateRes.status);
   return send(res,502,{error:"申込情報を更新できません。データベース設定を確認してください。"});
  }
  const changedStatus=hasStatus&&before.status!==status;
  const changedNote=hasNote&&(before.admin_note||"")!==note;
  const events=[];
  if(changedStatus)events.push({application_id:id,actor_id:user.id,actor_email:user.email||"",action:"status_changed",old_status:before.status,new_status:status});
  if(changedNote)events.push({application_id:id,actor_id:user.id,actor_email:user.email||"",action:"note_updated",old_status:updatedRows[0]?.status||before.status,new_status:updatedRows[0]?.status||before.status});
  let auditWarning=false;
  if(events.length){
   const logRes=await fetch(base()+"/rest/v1/membership_admin_audit",{
    method:"POST",
    headers:{...headers,Prefer:"return=minimal"},
    body:JSON.stringify(events)
   });
   auditWarning=!logRes.ok;
  }
  let memberCreated=false,memberWarning=false;
  if(changedStatus&&status==="approved"){
   const app=decryptRow(updatedRows[0]||before);
   const linked=await fetch(base()+"/rest/v1/members?source_application_id=eq."+encodeURIComponent(id)+"&select=id,membership_status",{headers});
   const linkedRows=await linked.json().catch(()=>[]);
   if(linked.ok&&linkedRows.length){
    const current=linkedRows[0];
    if(current.membership_status!=="active"){
     await fetch(base()+"/rest/v1/members?id=eq."+encodeURIComponent(current.id),{method:"PATCH",headers:{...headers,Prefer:"return=minimal"},body:JSON.stringify({membership_status:"active",joined_at:new Date().toISOString(),left_at:null,updated_at:new Date().toISOString()})});
    }
   }else if(linked.ok){
    const memberNumber="NSWRC-"+new Date().getFullYear()+"-"+Math.random().toString(36).slice(2,7).toUpperCase();
    const created=await fetch(base()+"/rest/v1/members",{method:"POST",headers:{...headers,Prefer:"return=minimal"},body:JSON.stringify({source_application_id:id,member_number:memberNumber,full_name:encrypt(app.full_name),full_name_kana:app.full_name_kana?encrypt(app.full_name_kana):"",email:app.email,radio_license_number:app.radio_license_number?encrypt(app.radio_license_number):"",affiliation:app.affiliation||"",grade:app.grade||"",callsign:app.callsign||"",radio_license_status:app.radio_license_status||"unknown",radio_license_class:app.radio_license_class||"",region:app.region||"",joined_at:new Date().toISOString(),membership_status:"active",email_opt_in:app.email_opt_in===true})});
    memberCreated=created.ok;memberWarning=!created.ok;
   }else memberWarning=true;
  }
  if(changedStatus&&status==="withdrawn"){
   const linked=await fetch(base()+"/rest/v1/members?source_application_id=eq."+encodeURIComponent(id)+"&select=id,membership_status",{headers});
   const linkedRows=await linked.json().catch(()=>[]);
   if(linked.ok&&linkedRows.length){
    const current=linkedRows[0],leftAt=new Date().toISOString();
    await fetch(base()+"/rest/v1/members?id=eq."+encodeURIComponent(current.id),{method:"PATCH",headers:{...headers,Prefer:"return=minimal"},body:JSON.stringify({membership_status:"withdrawn",left_at:leftAt,updated_at:leftAt})});
    await fetch(base()+"/rest/v1/member_activities",{method:"POST",headers:{...headers,Prefer:"return=minimal"},body:JSON.stringify({member_id:current.id,activity_type:"other",title:"入会申込の取下げに伴い退会処理",description:"管理画面で申込ステータスが取下げに変更されました。",happened_at:leftAt,created_by:user.id,created_by_email:user.email||""})});
   }
  }
  return send(res,200,{application:updatedRows[0]?safeApplication(updatedRows[0]):null,audit_warning:auditWarning,member_created:memberCreated,member_warning:memberWarning});
 }catch(error){
  console.error("Admin API request failed",error);
  return send(res,502,{error:"管理APIまたはデータベースへの接続に失敗しました。時間をおいて再度お試しください。"});
 }
};
