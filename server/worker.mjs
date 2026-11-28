import {ApiError,normalizeBookingInput,normalizeProfileUpdate,validateLogoMeta} from './core.mjs';
import {publicState,createBookingHold,bookingForToken,setBookingLogo,markCheckoutCreated,markPaymentFailed,markPaymentCancelled,finalizePaidBooking,myBooking,readSettings,recordView,updateSponsorProfile} from './db.mjs';
import {paymentProviderReady,createCheckoutSession,verifyPaymentWebhook,issueRefund} from './payment-provider.mjs';

const json=(data,status=200,headers={})=>new Response(JSON.stringify(data),{
  status,
  headers:{'content-type':'application/json; charset=utf-8','cache-control':'no-store',...headers}
});
const ok=data=>json({ok:true,...data});
const fail=error=>{
  if(error instanceof ApiError)return json({ok:false,error:error.code,message:error.message,details:error.details??null},error.status);
  console.error(error);
  return json({ok:false,error:'INTERNAL_ERROR',message:'Unexpected server error.'},500);
};
const requireDb=env=>{if(!env.DB)throw new ApiError(503,'DATABASE_NOT_CONFIGURED','Database binding is not configured.');return env.DB;};
const bearer=request=>{
  const value=request.headers.get('authorization')||'';
  const match=value.match(/^Bearer\s+(.+)$/i);
  if(!match)throw new ApiError(401,'AUTH_REQUIRED','Booking access token is required.');
  return match[1].trim();
};
const admin=(request,env)=>{
  const value=request.headers.get('authorization')||'';
  const expected=env.ADMIN_SECRET;
  if(!expected||value!==`Bearer ${expected}`)throw new ApiError(401,'ADMIN_AUTH_REQUIRED','Admin authorization failed.');
};
const randomToken=()=>{
  const bytes=new Uint8Array(32);crypto.getRandomValues(bytes);
  return [...bytes].map(b=>b.toString(16).padStart(2,'0')).join('');
};
const hash=async text=>{
  const bytes=new TextEncoder().encode(text);
  const digest=new Uint8Array(await crypto.subtle.digest('SHA-256',bytes));
  return [...digest].map(b=>b.toString(16).padStart(2,'0')).join('');
};
const parseJson=async request=>{try{return await request.json();}catch{throw new ApiError(400,'INVALID_JSON','Request body must be valid JSON.');}};
const holdMinutes=env=>Math.min(30,Math.max(5,Number(env.BOOKING_HOLD_MINUTES)||15));
const bytesToBase64=buffer=>{
  const bytes=new Uint8Array(buffer);
  let binary='';
  const chunk=0x8000;
  for(let i=0;i<bytes.length;i+=chunk)binary+=String.fromCharCode(...bytes.subarray(i,i+chunk));
  return btoa(binary);
};
const base64ToBytes=value=>{
  const binary=atob(String(value||''));
  const bytes=new Uint8Array(binary.length);
  for(let i=0;i<binary.length;i++)bytes[i]=binary.charCodeAt(i);
  return bytes;
};

async function verifyTurnstile(body,request,env){
  if(env.TURNSTILE_REQUIRED!=='true')return;
  if(!env.TURNSTILE_SECRET)throw new ApiError(503,'TURNSTILE_NOT_CONFIGURED','Bot protection is required but not configured.');
  const token=String(body.turnstile_token||'').trim();
  if(!token)throw new ApiError(400,'TURNSTILE_REQUIRED','Complete the verification challenge.');
  const form=new URLSearchParams();
  form.set('secret',env.TURNSTILE_SECRET);
  form.set('response',token);
  const ip=request.headers.get('cf-connecting-ip');
  if(ip)form.set('remoteip',ip);
  const response=await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify',{
    method:'POST',headers:{'content-type':'application/x-www-form-urlencoded'},body:form
  });
  const result=await response.json().catch(()=>null);
  if(!result?.success)throw new ApiError(403,'TURNSTILE_FAILED','Verification failed. Try again.');
}

async function viewerHash(request,env){
  const ip=request.headers.get('cf-connecting-ip')||'';
  const ua=(request.headers.get('user-agent')||'').slice(0,180);
  const clientId=(request.headers.get('x-protest-viewer')||'').trim().slice(0,128);
  const day=new Date().toISOString().slice(0,10);
  const salt=env.VIEW_HASH_SALT||'protest2-view-dedupe-v1';
  const identity=clientId?['client',clientId]:['fallback',ip,ua];
  return hash([salt,...identity,day].join('|'));
}

let freshLaunchResetPromise=null;
async function ensureFreshLaunchReset(env){
  if(env.FRESH_LAUNCH_RESET!=='true'||!env.DB)return;
  if(freshLaunchResetPromise)return freshLaunchResetPromise;
  freshLaunchResetPromise=(async()=>{
    const key=env.FRESH_LAUNCH_RESET_KEY||'fresh_launch_reset_2026_10_03_v1';
    const done=await env.DB.prepare('SELECT value FROM settings WHERE key=?').bind(key).first();
    if(done?.value==='1')return;
    const now=new Date().toISOString();
    await env.DB.batch([
      env.DB.prepare("UPDATE placements SET current_booking_id=NULL,current_sponsor_id=NULL,current_amount_cents=NULL,current_logo_asset_id=NULL,version=0,print_locked=0,updated_at=?").bind(now),
      env.DB.prepare('DELETE FROM view_events'),
      env.DB.prepare('DELETE FROM refunds'),
      env.DB.prepare('DELETE FROM payment_events'),
      env.DB.prepare('DELETE FROM activity'),
      env.DB.prepare('DELETE FROM spot_holds'),
      env.DB.prepare('DELETE FROM assets'),
      env.DB.prepare('DELETE FROM bookings'),
      env.DB.prepare('DELETE FROM sponsors'),
      env.DB.prepare("INSERT INTO settings(key,value,updated_at) VALUES('bookings_open','1',?) ON CONFLICT(key) DO UPDATE SET value='1',updated_at=excluded.updated_at").bind(now),
      env.DB.prepare("INSERT INTO settings(key,value,updated_at) VALUES('print_lock_at','',?) ON CONFLICT(key) DO UPDATE SET value='',updated_at=excluded.updated_at").bind(now),
      env.DB.prepare("INSERT INTO settings(key,value,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value='1',updated_at=excluded.updated_at").bind(key,'1',now)
    ]);
  })().catch(error=>{
    freshLaunchResetPromise=null;
    throw error;
  });
  return freshLaunchResetPromise;
}

const automaticRefundsEnabled=env=>{
  if(env.DODO_ENVIRONMENT==='test_mode')return env.AUTO_REFUNDS_TEST_MODE==='true';
  if(env.DODO_ENVIRONMENT==='live_mode')return env.AUTO_REFUNDS_LIVE_MODE==='true';
  return false;
};

const refundDbStatus=status=>{
  if(status==='succeeded')return 'succeeded';
  if(status==='failed')return 'failed';
  return 'processing';
};

async function processRefundQueue(db,env,{sourceBookingId='',includeFailed=false}={}){
  const statuses=includeFailed?"('pending','failed')":"('pending')";
  const filter=sourceBookingId?' AND r.source_booking_id=?':'';
  const query=`
    SELECT r.*,b.payment_provider,b.provider_payment_id,b.provider_customer_id,b.slot_id,b.sponsor_id
    FROM refunds r
    JOIN bookings b ON b.id=r.booking_id
    WHERE r.status IN ${statuses}${filter}
    ORDER BY r.created_at ASC
    LIMIT 20
  `;
  const statement=db.prepare(query);
  const {results=[]}=sourceBookingId
    ?await statement.bind(sourceBookingId).all()
    :await statement.all();
  const processed=[];

  for(const refund of results){
    const now=new Date().toISOString();
    const claim=await db.prepare("UPDATE refunds SET status='processing',last_error='',updated_at=? WHERE id=? AND status=?")
      .bind(now,refund.id,refund.status).run();
    if(!(Number(claim.meta?.changes)||0))continue;

    try{
      const issued=await issueRefund(env,refund);
      const status=refundDbStatus(issued.status);
      const amount=Math.max(1,Number(issued.amount_cents)||Number(refund.amount_cents));
      await db.prepare('UPDATE refunds SET status=?,provider_refund_id=?,amount_cents=?,last_error=?,updated_at=? WHERE id=?')
        .bind(status,issued.refund_id,amount,'',new Date().toISOString(),refund.id).run();
      if(status==='succeeded'){
        await db.prepare("UPDATE bookings SET status='refunded',updated_at=? WHERE id=? AND status='paid'")
          .bind(new Date().toISOString(),refund.booking_id).run();
      }
      processed.push({id:refund.id,status,provider_refund_id:issued.refund_id});
    }catch(error){
      await db.prepare("UPDATE refunds SET status='failed',last_error=?,updated_at=? WHERE id=?")
        .bind(String(error?.message||error).slice(0,500),new Date().toISOString(),refund.id).run();
      processed.push({id:refund.id,status:'failed'});
    }
  }
  return processed;
}

async function applyRefundWebhook(db,event){
  let refund=null;
  if(event.internal_refund_id){
    refund=await db.prepare('SELECT * FROM refunds WHERE id=?').bind(event.internal_refund_id).first();
  }
  if(!refund&&event.refund_id){
    refund=await db.prepare('SELECT * FROM refunds WHERE provider_refund_id=?').bind(event.refund_id).first();
  }
  if(!refund&&event.payment_id){
    refund=await db.prepare(`
      SELECT r.*
      FROM refunds r
      JOIN bookings b ON b.id=r.booking_id
      WHERE b.provider_payment_id=?
        AND r.status IN ('pending','processing','failed')
      ORDER BY r.created_at DESC
      LIMIT 1
    `).bind(event.payment_id).first();
  }
  if(!refund)return {matched:false};

  const status=event.type==='refund.succeeded'?'succeeded':'failed';
  const amount=Math.max(1,Number(event.refund_amount_cents)||Number(refund.amount_cents));
  await db.prepare('UPDATE refunds SET status=?,provider_refund_id=?,amount_cents=?,last_error=?,updated_at=? WHERE id=?')
    .bind(
      status,
      event.refund_id||refund.provider_refund_id||'',
      amount,
      status==='failed'?'Dodo reported that the refund failed.':'',
      new Date().toISOString(),
      refund.id
    ).run();

  if(status==='succeeded'){
    await db.prepare("UPDATE bookings SET status='refunded',updated_at=? WHERE id=? AND status='paid'")
      .bind(new Date().toISOString(),refund.booking_id).run();
  }
  return {matched:true,id:refund.id,status};
}

let dataFastStatsCache={expiresAt:0,value:null};
async function publicDataFastStats(){
  const now=Date.now();
  if(dataFastStatsCache.value&&dataFastStatsCache.expiresAt>now)return dataFastStatsCache.value;
  const websiteId='6ac1b7f9dba3b3e23525f59b';
  const base='https://datafa.st/api/analytics';
  const [realtimeResponse,analyticsResponse]=await Promise.all([
    fetch(base+'/realtime?websiteId='+websiteId+'&publicView=1',{headers:{accept:'application/json'}}),
    fetch(base+'/main?websiteId='+websiteId+'&period=all&isPublic=true&publicView=1',{headers:{accept:'application/json'}})
  ]);
  if(!realtimeResponse.ok||!analyticsResponse.ok)throw new ApiError(502,'DATAFAST_UNAVAILABLE','Public analytics are temporarily unavailable.');
  const [realtime,analytics]=await Promise.all([realtimeResponse.json(),analyticsResponse.json()]);
  const online=Math.max(0,Number(realtime?.count)||0);
  const views=(Array.isArray(analytics?.processedData)?analytics.processedData:[])
    .reduce((sum,row)=>sum+Math.max(0,Number(row?.pageviews)||0),0);
  const value={online,views,updated_at:new Date().toISOString()};
  dataFastStatsCache={expiresAt:now+30000,value};
  return value;
}

async function route(request,env,ctx){
  const url=new URL(request.url);
  const path=url.pathname;
  const method=request.method.toUpperCase();

  if(path==='/api/datafast-stats'&&method==='GET')return ok(await publicDataFastStats());

  if(path==='/api/health'&&method==='GET'){
    let settings={};
    if(env.DB){try{settings=await readSettings(env.DB);}catch{}}
    return ok({
      backend:'protest2-v1',
      database:Boolean(env.DB),
      logo_storage:Boolean(env.DB),
      payment_provider:paymentProviderReady(env),
      payment_environment:env.DODO_ENVIRONMENT||'',
      webhook_configured:Boolean(env.DODO_PAYMENTS_WEBHOOK_KEY),
      automatic_live_refunds:env.AUTO_REFUNDS_LIVE_MODE==='true',
      bookings_open:settings.bookings_open==='1',
      print_lock_at:settings.print_lock_at||''
    });
  }

  if(path==='/api/config'&&method==='GET'){
    const settings=await readSettings(requireDb(env));
    return ok({
      bookings_open:settings.bookings_open==='1'&&paymentProviderReady(env),
      database_bookings_open:settings.bookings_open==='1',
      payment_provider_ready:paymentProviderReady(env),
      payment_provider:env.PAYMENT_PROVIDER||'none',
      payment_environment:env.DODO_ENVIRONMENT||'',
      webhook_configured:Boolean(env.DODO_PAYMENTS_WEBHOOK_KEY),
      automatic_live_refunds:env.AUTO_REFUNDS_LIVE_MODE==='true',
      print_lock_at:settings.print_lock_at||'',
      terms_version:settings.terms_version||''
    });
  }

  if(path==='/api/public-state'&&method==='GET')return ok(await publicState(requireDb(env)));

  if(path==='/api/bookings/prepare'&&method==='POST'){
    const db=requireDb(env);
    if(!paymentProviderReady(env))throw new ApiError(503,'PAYMENT_PROVIDER_NOT_CONFIGURED','Payments are still disabled.');
    const body=await parseJson(request);
    await verifyTurnstile(body,request,env);
    const input=normalizeBookingInput(body);
    const bookingId=crypto.randomUUID();
    const token=randomToken();
    const tokenHash=await hash(token);
    const created=await createBookingHold(db,input,{bookingId,tokenHash,holdMinutes:holdMinutes(env)});
    return ok({
      booking_id:bookingId,
      manage_token:token,
      hold_expires_at:created.expiresAt,
      minimum_cents:created.minimumCents,
      amount_cents:input.amountCents,
      next_minimum_cents:input.amountCents*2
    });
  }

  const logoMatch=path.match(/^\/api\/bookings\/([^/]+)\/logo$/);
  if(logoMatch&&method==='PUT'){
    const db=requireDb(env);
    const tokenHash=await hash(bearer(request));
    const booking=await bookingForToken(db,tokenHash,decodeURIComponent(logoMatch[1]));
    const contentType=(request.headers.get('content-type')||'').split(';')[0].trim().toLowerCase();
    const body=await request.arrayBuffer();
    validateLogoMeta(contentType,body.byteLength);
    if(!['pending','checkout_created'].includes(booking.status))throw new ApiError(409,'BOOKING_NOT_EDITABLE','This booking can no longer be edited.');
    const assetId=crypto.randomUUID();
    const now=new Date().toISOString();
    const dataBase64=bytesToBase64(body);
    await db.batch([
      db.prepare("INSERT INTO assets(id,booking_id,object_key,content_type,size_bytes,is_public,moderation_status,created_at,data_base64) VALUES(?,?,?,?,?,0,?,?,?)")
        .bind(assetId,booking.id,'d1:'+assetId,contentType,body.byteLength,env.AUTO_APPROVE_LOGOS==='true'?'approved':'pending',now,dataBase64),
      db.prepare('UPDATE bookings SET logo_asset_id=?,updated_at=? WHERE id=?')
        .bind(assetId,now,booking.id)
    ]);
    await setBookingLogo(db,booking.id,assetId);
    return ok({asset_id:assetId});
  }

  const assetMatch=path.match(/^\/api\/assets\/([^/]+)$/);
  if(assetMatch&&method==='GET'){
    const db=requireDb(env);
    const asset=await db.prepare('SELECT id,content_type,data_base64 FROM assets WHERE id=? AND is_public=1').bind(decodeURIComponent(assetMatch[1])).first();
    if(!asset?.data_base64)throw new ApiError(404,'ASSET_NOT_FOUND','Asset not found.');
    return new Response(base64ToBytes(asset.data_base64),{headers:{
      'content-type':asset.content_type,
      'cache-control':'public, max-age=86400, immutable',
      'etag':'"'+asset.id+'"'
    }});
  }

  if(path==='/api/payments/session'&&method==='POST'){
    const db=requireDb(env);
    const tokenHash=await hash(bearer(request));
    const body=await parseJson(request);
    const booking=await bookingForToken(db,tokenHash,String(body.booking_id||''));
    if(!booking.logo_asset_id)throw new ApiError(409,'LOGO_REQUIRED','Upload the approved logo before checkout.');
    const asset=await db.prepare('SELECT moderation_status FROM assets WHERE id=?').bind(booking.logo_asset_id).first();
    if(asset?.moderation_status!=='approved')throw new ApiError(409,'LOGO_NOT_APPROVED','Logo must be approved before payment can start.');
    if(!['pending','checkout_created'].includes(booking.status))throw new ApiError(409,'BOOKING_NOT_PAYABLE','This booking cannot be paid.');
    if(new Date(booking.hold_expires_at)<=new Date())throw new ApiError(409,'BOOKING_EXPIRED','This booking hold has expired.');
    if(!paymentProviderReady(env))throw new ApiError(503,'PAYMENT_PROVIDER_NOT_CONFIGURED','Payment provider is not connected yet.');
    const session=await createCheckoutSession(env,booking,request);
    await markCheckoutCreated(db,booking.id,session.provider,session.checkout_id);
    return ok({checkout_url:session.checkout_url,checkout_id:session.checkout_id,provider:session.provider});
  }

  if(path==='/api/webhooks/payment'&&method==='POST'){
    const db=requireDb(env);
    if(!paymentProviderReady(env))throw new ApiError(503,'PAYMENT_PROVIDER_NOT_CONFIGURED','Payment webhook is not active.');
    const event=await verifyPaymentWebhook(env,request);
    const existing=await db.prepare('SELECT * FROM payment_events WHERE provider=? AND event_id=?').bind(event.provider,event.event_id).first();
    if(existing?.status==='processed')return ok({duplicate:true});
    if(!existing){
      await db.prepare('INSERT INTO payment_events(provider,event_id,event_type,booking_id,payload_json,status,created_at) VALUES(?,?,?,?,?,?,?)')
        .bind(event.provider,event.event_id,event.type,event.booking_id||'',event.payload_json||'', 'received',new Date().toISOString()).run();
    }
    try{
      let refundResult=null;
      if(event.type==='payment.succeeded'){
        await finalizePaidBooking(db,{
          bookingId:event.booking_id,provider:event.provider,paymentId:event.payment_id,
          customerId:event.customer_id||'',amountCents:event.amount_cents
        });
        if(automaticRefundsEnabled(env)){
          refundResult=await processRefundQueue(db,env,{sourceBookingId:event.booking_id});
        }
      }else if(event.type==='payment.failed'){
        await markPaymentFailed(db,{
          bookingId:event.booking_id,provider:event.provider,paymentId:event.payment_id,
          customerId:event.customer_id||''
        });
      }else if(event.type==='payment.cancelled'){
        await markPaymentCancelled(db,{
          bookingId:event.booking_id,provider:event.provider,paymentId:event.payment_id,
          customerId:event.customer_id||''
        });
      }else if(event.type==='refund.succeeded'||event.type==='refund.failed'){
        refundResult=await applyRefundWebhook(db,event);
      }
      await db.prepare("UPDATE payment_events SET status='processed',processed_at=? WHERE provider=? AND event_id=?")
        .bind(new Date().toISOString(),event.provider,event.event_id).run();
      return ok({processed:true,refund:refundResult});
    }catch(error){
      await db.prepare("UPDATE payment_events SET status='failed',last_error=? WHERE provider=? AND event_id=?")
        .bind(String(error?.message||error).slice(0,500),event.provider,event.event_id).run();
      throw error;
    }
  }

  if(path==='/api/me'&&method==='GET'){
    const tokenHash=await hash(bearer(request));
    const data=await myBooking(requireDb(env),tokenHash);
    return ok({booking:{
      id:data.booking.id,slot_id:data.booking.slot_id,amount_cents:data.booking.amount_cents,status:data.booking.status,
      hold_expires_at:data.booking.hold_expires_at,paid_at:data.booking.paid_at||'',created_at:data.booking.created_at
    },sponsor:data.sponsor,refunds:data.refunds});
  }

  if(path==='/api/me/profile'&&method==='PATCH'){
    const db=requireDb(env);
    const tokenHash=await hash(bearer(request));
    const profile=normalizeProfileUpdate(await parseJson(request));
    return ok({sponsor:await updateSponsorProfile(db,tokenHash,profile)});
  }

  const viewMatch=path.match(/^\/api\/sponsors\/([^/]+)\/view$/);
  if(viewMatch&&method==='POST'){
    const db=requireDb(env);
    const sponsorId=decodeURIComponent(viewMatch[1]);
    const exists=await db.prepare("SELECT id FROM sponsors WHERE id=? AND status='active'").bind(sponsorId).first();
    if(!exists)throw new ApiError(404,'SPONSOR_NOT_FOUND','Sponsor not found.');
    const day=new Date().toISOString().slice(0,10);
    const vhash=await viewerHash(request,env);
    return ok(await recordView(db,{sponsorId,viewerHash:vhash,day}));
  }

  if(path==='/api/admin/overview'&&method==='GET'){
    admin(request,env);
    const db=requireDb(env);
    const [bookings,refunds,holds,assets]=await Promise.all([
      db.prepare("SELECT id,slot_id,amount_cents,status,brand_name,created_at,paid_at FROM bookings ORDER BY created_at DESC LIMIT 100").all(),
      db.prepare("SELECT * FROM refunds WHERE status!='succeeded' ORDER BY created_at ASC LIMIT 100").all(),
      db.prepare("SELECT * FROM spot_holds ORDER BY expires_at ASC").all(),
      db.prepare("SELECT id,booking_id,content_type,size_bytes,moderation_status,created_at FROM assets WHERE moderation_status='pending' ORDER BY created_at ASC LIMIT 100").all()
    ]);
    return ok({bookings:bookings.results||[],refunds:refunds.results||[],holds:holds.results||[],pending_assets:assets.results||[]});
  }

  if(path==='/api/admin/settings'&&method==='POST'){
    admin(request,env);
    const db=requireDb(env),body=await parseJson(request),now=new Date().toISOString();
    const statements=[];
    if(typeof body.bookings_open==='boolean')statements.push(db.prepare("INSERT INTO settings(key,value,updated_at) VALUES('bookings_open',?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at").bind(body.bookings_open?'1':'0',now));
    if(body.print_lock_at!==undefined){
      const value=String(body.print_lock_at||'');
      if(value&&!Number.isFinite(new Date(value).valueOf()))throw new ApiError(400,'INVALID_PRINT_LOCK','print_lock_at must be an ISO date or empty.');
      statements.push(db.prepare("INSERT INTO settings(key,value,updated_at) VALUES('print_lock_at',?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at").bind(value,now));
    }
    if(statements.length)await db.batch(statements);
    return ok({settings:await readSettings(db)});
  }

  const moderationMatch=path.match(/^\/api\/admin\/assets\/([^/]+)\/moderation$/);
  if(moderationMatch&&method==='POST'){
    admin(request,env);
    const db=requireDb(env),body=await parseJson(request);
    if(!['approved','rejected'].includes(body.status))throw new ApiError(400,'INVALID_MODERATION_STATUS','Status must be approved or rejected.');
    const result=await db.prepare("UPDATE assets SET moderation_status=? WHERE id=? AND moderation_status='pending'")
      .bind(body.status,decodeURIComponent(moderationMatch[1])).run();
    if(!(Number(result.meta?.changes)||0))throw new ApiError(404,'ASSET_NOT_PENDING','Pending logo asset not found.');
    return ok({updated:true,status:body.status});
  }

  const refundMatch=path.match(/^\/api\/admin\/refunds\/([^/]+)\/status$/);
  if(refundMatch&&method==='POST'){
    admin(request,env);
    const db=requireDb(env),body=await parseJson(request);
    const allowed=new Set(['pending','processing','succeeded','failed']);
    if(!allowed.has(body.status))throw new ApiError(400,'INVALID_REFUND_STATUS','Invalid refund status.');
    await db.prepare('UPDATE refunds SET status=?,provider_refund_id=?,updated_at=? WHERE id=?')
      .bind(body.status,String(body.provider_refund_id||''),new Date().toISOString(),decodeURIComponent(refundMatch[1])).run();
    return ok({updated:true});
  }

  const testPaid=path.match(/^\/api\/admin\/bookings\/([^/]+)\/mark-paid$/);
  if(testPaid&&method==='POST'){
    admin(request,env);
    if(env.ALLOW_TEST_PAYMENTS!=='true')throw new ApiError(403,'TEST_PAYMENTS_DISABLED','Test payment finalization is disabled.');
    const db=requireDb(env),id=decodeURIComponent(testPaid[1]);
    const booking=await db.prepare('SELECT * FROM bookings WHERE id=?').bind(id).first();
    if(!booking)throw new ApiError(404,'BOOKING_NOT_FOUND','Booking not found.');
    const result=await finalizePaidBooking(db,{bookingId:id,provider:'manual_test',paymentId:'test_'+crypto.randomUUID(),amountCents:booking.amount_cents});
    return ok(result);
  }

  if(path==='/api/admin/refunds/process'&&method==='POST'){
    admin(request,env);
    if(!paymentProviderReady(env))throw new ApiError(503,'PAYMENT_PROVIDER_NOT_CONFIGURED','Automated refunds are not configured.');
    const processed=await processRefundQueue(requireDb(env),env,{includeFailed:true});
    return ok({processed});
  }

  if(path.startsWith('/api/'))throw new ApiError(404,'API_NOT_FOUND','API route not found.');
  return env.ASSETS?env.ASSETS.fetch(request):new Response('Not found',{status:404});
}

const COMING_SOON_HTML = "<!doctype html>\n<html lang=\"en\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"><meta name=\"theme-color\" content=\"#080808\"><meta name=\"description\" content=\"@ayushkwh is cooking something. Stay tuned.\"><title>@ayushkwh is cooking something...</title><style>\n*{box-sizing:border-box}html{color-scheme:dark}body{margin:0;min-height:100vh;min-height:100svh;display:grid;place-items:center;background:#080808;color:#f5f5f5;font-family:system-ui,-apple-system,BlinkMacSystemFont,\"Segoe UI\",sans-serif;text-align:center}main{padding:32px 24px;animation:reveal .7s ease both}h1{font-size:clamp(24px,5.4vw,54px);line-height:1.18;letter-spacing:-.05em;font-weight:650;margin:0}h1 a{color:inherit;text-decoration:none}h1 a:hover{text-decoration:underline;text-underline-offset:.13em}p{color:#777;font-size:12px;letter-spacing:.22em;margin:22px 0 0;text-transform:uppercase}footer{position:fixed;bottom:max(20px,env(safe-area-inset-bottom));left:0;right:0;display:flex;flex-wrap:wrap;justify-content:center;gap:14px;padding:0 16px;font-size:11px}footer a{color:#777;text-decoration:none}footer a:hover{color:#fff}a:focus-visible{outline:2px solid #aaa;outline-offset:5px}@keyframes reveal{from{opacity:0;transform:translateY(8px)}to{opacity:1;transform:translateY(0)}}@media(prefers-reduced-motion:reduce){main{animation:none}}\n</style></head><body><main><h1><a href=\"https://x.com/ayushkwh\" target=\"_blank\" rel=\"noopener noreferrer\">@ayushkwh</a> is cooking something...</h1><p>Stay tuned</p></main><footer><a href=\"/?sponsor=1\">Existing sponsor access</a><a href=\"/privacy.html\">Privacy</a><a href=\"/terms.html\">Terms</a><a href=\"/refund-policy.html\">Refund policy</a></footer></body></html>";

export default{
  async fetch(request,env,ctx){
    const url = new URL(request.url);
    if (["GET", "HEAD"].includes(request.method) && ["/", "/index.html"].includes(url.pathname) && !url.searchParams.has("sponsor") && !url.searchParams.has("payment")) {
      return new Response(request.method === "HEAD" ? null : COMING_SOON_HTML, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
    }
    try{
      await ensureFreshLaunchReset(env);
      return await route(request,env,ctx);
    }catch(error){
      return fail(error);
    }
  }
};
