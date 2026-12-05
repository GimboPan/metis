import crypto from 'node:crypto';

const DAY=86400000,START='2026-06-17',POS=['PO-26043','PO-26045','PO-26047'];
const SCHEMA=`
CREATE TABLE IF NOT EXISTS ap_run(id TEXT PRIMARY KEY,started_wall INTEGER,sim_start TEXT,day_ms INTEGER,status TEXT,last_tick_wall INTEGER);
CREATE TABLE IF NOT EXISTS ap_orders(po_id TEXT PRIMARY KEY,sent_sim TEXT,sent_wall INTEGER,confirmation_due TEXT,chases INTEGER DEFAULT 0,baseline TEXT);
CREATE TABLE IF NOT EXISTS ap_jobs(id TEXT PRIMARY KEY,kind TEXT,po_id TEXT,due_sim TEXT,payload TEXT,status TEXT DEFAULT 'queued',attempts INTEGER DEFAULT 0,last_error TEXT,completed_wall INTEGER);
CREATE TABLE IF NOT EXISTS ap_outbox(id TEXT PRIMARY KEY,po_id TEXT,kind TEXT,body TEXT,status TEXT DEFAULT 'pending',provider_receipt TEXT,sent_wall INTEGER);
CREATE TABLE IF NOT EXISTS ap_receipts(id TEXT PRIMARY KEY,receipt TEXT,accepted_wall INTEGER);
CREATE TABLE IF NOT EXISTS ap_notifications(id TEXT PRIMARY KEY,alert_id TEXT,title TEXT,created_wall INTEGER,seen_wall INTEGER);
CREATE TABLE IF NOT EXISTS ap_log(id INTEGER PRIMARY KEY AUTOINCREMENT,sim_time TEXT,wall_time INTEGER,kind TEXT,po_id TEXT,detail TEXT);
CREATE TABLE IF NOT EXISTS ap_decisions(request_id TEXT PRIMARY KEY,alert_id TEXT,choice TEXT,result TEXT);
`;

export class Runtime {
  constructor(store,{now=()=>Date.now(),dayMs=3000,failSend=()=>false}={}) {
    Object.assign(this,store);this.now=now;this.dayMs=dayMs;this.failSend=failSend;
    this.startedAt=now();this.lastTickWall=now();this.lastError=null;this.tail=Promise.resolve();
    this.getDb().run(SCHEMA);
    this.q.run("UPDATE ap_jobs SET status='queued' WHERE status='running'");
    this.persist();
  }
  serialize(fn){const p=this.tail.then(fn);this.tail=p.catch(()=>{});return p;}
  run(){return this.q.get('SELECT * FROM ap_run LIMIT 1');}
  clock(){
    const r=this.run();if(!r)return START+'T00:00:00.000Z';
    const finished=this.getSetting('ap_finished_sim');if(finished)return finished;
    // Bound an accelerated demo left unattended overnight; future queued work
    // extends this horizon. Normal production clocks are intentionally not wired.
    const last=this.q.get('SELECT MAX(due_sim) AS due FROM ap_jobs')?.due;
    const horizon=Math.max(Date.parse(START)+60*DAY,last?Date.parse(last)+DAY:0);
    return new Date(Math.min(horizon,Date.parse(r.sim_start+'T00:00:00Z')+Math.max(0,this.now()-r.started_wall)/r.day_ms*DAY)).toISOString();
  }
  after(days,from=this.clock()){return new Date(Date.parse(from)+days*DAY).toISOString();}
  log(kind,po,detail){this.q.run('INSERT INTO ap_log(sim_time,wall_time,kind,po_id,detail) VALUES(?,?,?,?,?)',this.clock(),this.now(),kind,po,detail);}
  enqueue(id,kind,po,due,payload={}){this.q.run('INSERT OR IGNORE INTO ap_jobs(id,kind,po_id,due_sim,payload) VALUES(?,?,?,?,?)',id,kind,po,due,JSON.stringify(payload));}
  lines(po){return this.q.all('SELECT * FROM po_lines WHERE po_id=?',po);}
  openAlerts(po){return this.q.all("SELECT * FROM alerts WHERE status IN ('open','snoozed','in_progress')").filter(a=>JSON.parse(a.action_payload||'{}').po_id===po);}
  blocking(po){return this.openAlerts(po).some(a=>a.action_type.startsWith('approve_')||!['customer_impact','arrival_delay'].includes(JSON.parse(a.action_payload||'{}').followup_kind));}
  start(){
    if(this.run())return {duplicate:true,id:this.run().id};
    const id='AOTEA-'+crypto.randomUUID().slice(0,8),wall=this.now();
    this.transaction(()=>{
      this.q.run('INSERT INTO ap_run VALUES(?,?,?,?,?,?)',id,wall,START,this.dayMs,'running',wall);
      this.setSimDate(START);
      for(const po of POS){
        const baseline=this.lines(po),due=this.after(3);
        this.q.run('INSERT INTO ap_orders(po_id,sent_sim,sent_wall,confirmation_due,baseline) VALUES(?,?,?,?,?)',po,this.clock(),wall,due,JSON.stringify(baseline));
        this.q.run("UPDATE po_lines SET qty_confirmed=0,status='ordered',last_supplier_touch=NULL WHERE po_id=?",po);
        // This is a new synthetic PO-send event. Retain the old baseline separately.
        this.q.run('UPDATE purchase_orders SET created_at=?,source=? WHERE id=?',START,'aotea_background_simulation',po);
        this.log('po_sent',po,'模拟 PO 已发送；后台已登记确认截止时间。');
        this.enqueue('chase:'+po+':1','chase',po,due,{number:1});
      }
      this.enqueue('mail:price','supplier_message','PO-26045',this.after(.5),{text:'PO-26045\nHX-IR41 qty 400 unit price USD 26.40 ETA Auckland 2026-06-30'});
      this.enqueue('mail:delay','supplier_message','PO-26043',this.after(.8),{text:'PO-26043\nBW-TD100 qty 2 revised ETA Auckland 2026-08-10'});
      this.log('started',null,'Aotea 自动接管已启动；等待模拟邮箱事件，未调用下一步演示脚本。');
    });this.persist();return {duplicate:false,id};
  }
  async tick(){
    const run=this.run();if(!run)return;
    const day=this.clock().slice(0,10);if(day!==this.simDate())this.setSimDate(day);
    // Limited batches keep the HTTP approval queue responsive after a long restart.
    for(let n=0;n<30;n++){
      const job=this.q.get("SELECT * FROM ap_jobs WHERE status='queued' AND due_sim<=? ORDER BY due_sim,id LIMIT 1",this.clock());
      if(!job)break;
      this.q.run("UPDATE ap_jobs SET status='running',attempts=attempts+1 WHERE id=?",job.id);this.persist();
      try{
        await this.execute(job,JSON.parse(job.payload));
        this.q.run("UPDATE ap_jobs SET status='done',last_error=NULL,completed_wall=? WHERE id=?",this.now(),job.id);
      }catch(e){
        const attempts=job.attempts+1,final=attempts>=3;
        this.q.run('UPDATE ap_jobs SET status=?,due_sim=?,last_error=? WHERE id=?',final?'failed':'queued',this.after(.5),String(e.message),job.id);
        this.log(final?'job_failed':'job_retry',job.po_id,`${job.kind}：${e.message}${final?'；等待人工重试':'；后台将重试'}`);
        if(final)this.notify('job:'+job.id,null,'任务需处理：'+job.po_id+' / '+job.kind);
      }
      this.persist();
    }
    this.reconcile();
    this.lastTickWall=this.now();this.persist();this.lastError=null;
  }
  async execute(j,p){
    if(j.kind==='supplier_message'){
      const result=await this.Engine.intake(p.text);
      if(!result.duplicate)this.log('message_processed',j.po_id,`模拟邮箱已读取：${result.autoCount} 项自动更新，${result.alerts.length} 项交人决定。`);
      return;
    }
    if(j.kind==='chase'){
      if(this.lines(j.po_id).every(l=>l.qty_confirmed>=l.qty_ordered)||this.blocking(j.po_id)){
        this.log('chase_cancelled',j.po_id,'已收到确认或已进入人工决定，取消这次确认跟催。');return;
      }
      this.queueMail('reminder:'+j.po_id+':'+p.number,j.po_id,'reminder',`请确认 ${j.po_id} 的数量和 ETA。第 ${p.number} 次跟催。`,{number:p.number});return;
    }
    if(j.kind==='send'){
      const out=this.q.get('SELECT * FROM ap_outbox WHERE id=?',p.id);if(out.status==='sent')return;
      // Durable simulated provider receipt makes a crash between send and ack safe.
      let receipt=this.q.get('SELECT * FROM ap_receipts WHERE id=?',p.id);
      if(!receipt){
        if(this.failSend(out,j.attempts+1))throw Error('模拟邮箱暂时不可用');
        receipt={receipt:'SIM-ACK-'+crypto.createHash('sha256').update(p.id).digest('hex').slice(0,12)};
        this.q.run('INSERT INTO ap_receipts VALUES(?,?,?)',p.id,receipt.receipt,this.now());this.persist();
      }
      this.transaction(()=>{
        this.q.run("UPDATE ap_outbox SET status='sent',provider_receipt=?,sent_wall=? WHERE id=?",receipt.receipt,this.now(),p.id);
        this.log('simulated_send',j.po_id,`${out.kind==='reminder'?'确认跟催':'接受确认通知'}已被模拟供应商邮箱接收；回执 ${receipt.receipt}。`);
        if(out.kind==='reminder'){
          this.q.run('UPDATE ap_orders SET chases=MAX(chases,?) WHERE po_id=?',p.number,j.po_id);
          if(j.po_id==='PO-26047')this.enqueue('mail:after-chase','supplier_message',j.po_id,this.after(.7),{text:'PO-26047 all lines confirmed as scheduled.'});
          if(p.number<3)this.enqueue('chase:'+j.po_id+':'+(p.number+1),'chase',j.po_id,this.after(2),{number:p.number+1});
          else this.addAlert({priority:'critical',title:j.po_id+' 三次跟催无确认',source:'Background confirmation SLA',action:{type:'acknowledge',payload:{po_id:j.po_id,followup_kind:'confirmation_silence'}}});
        }
      });return;
    }
    if(['dispatch','count'].includes(j.kind)){
      if(this.blocking(j.po_id))throw Error('该 PO 仍有未解决的业务决定');
      const l=this.lines(j.po_id).find(x=>x.id===p.line_id),supplier=this.q.get('SELECT supplier_id FROM purchase_orders WHERE id=?',j.po_id).supplier_id;
      const x={id:j.id,source_ref:j.id,po_id:j.po_id,line_no:l.line_no,sku:l.sku,supplier_id:supplier,shipment_id:'BG-'+l.po_id+'-'+l.line_no,occurred_on:this.simDate(),qty:l.qty_ordered,batch_number:'BG-'+l.sku,expiry_date:'2029-12-31'};
      const result=j.kind==='dispatch'?this.Engine.recordFulfillment([{...x,kind:'dispatch'}]):this.Engine.recordReceivingCount({...x,observed_qty:l.qty_ordered,final_delivery:true});
      if(!(result.duplicate||Array.isArray(result)&&result.every(x=>x.duplicate)))this.log(j.kind,j.po_id,`${l.sku} ${j.kind==='dispatch'?'模拟发货通知':'模拟仓库点收'} ${l.qty_ordered}；主项目履约规则已处理。`);
      return;
    }
    throw Error('Unsupported background job');
  }
  queueMail(id,po,kind,body,extra={}){
    this.q.run('INSERT OR IGNORE INTO ap_outbox(id,po_id,kind,body) VALUES(?,?,?,?)',id,po,kind,body);
    this.enqueue('send:'+id,'send',po,this.clock(),{id,...extra});
  }
  notify(id,alert,title){this.q.run('INSERT OR IGNORE INTO ap_notifications(id,alert_id,title,created_wall) VALUES(?,?,?,?)',id,alert,title,this.now());}
  reconcile(){
    const orders=this.q.all('SELECT * FROM ap_orders');
    for(const o of orders){
      const ls=this.lines(o.po_id),blocked=this.blocking(o.po_id);
      for(const a of this.openAlerts(o.po_id))this.notify('alert:'+a.id,a.id,a.title);
      if(ls.every(l=>l.qty_confirmed>=l.qty_ordered)&&!blocked){
        this.q.run("UPDATE ap_jobs SET status='cancelled' WHERE po_id=? AND kind='chase' AND status='queued'",o.po_id);
        this.queueMail('accepted:'+o.po_id,o.po_id,'accepted',`${o.po_id} 确认已记录，继续按已接受计划履约。`);
        for(const l of ls){
          if(l.qty_received>=l.qty_ordered)continue;
          const eta=Date.parse(l.promise_date+'T12:00:00Z'),now=Date.parse(this.clock());
          const dispatch=new Date(Math.max(now+DAY,eta-2*DAY)).toISOString(),count=new Date(Math.max(now+2*DAY,eta)).toISOString();
          this.enqueue('dispatch-'+l.po_id+'-'+l.line_no,'dispatch',o.po_id,dispatch,{line_id:l.id});
          this.enqueue('count-'+l.po_id+'-'+l.line_no,'count',o.po_id,count,{line_id:l.id});
        }
      }
    }
    // Only monitor the managed lines that have entered a confirmed delivery plan.
    this.Engine.monitorArrival(orders.flatMap(o=>this.lines(o.po_id).filter(l=>l.qty_confirmed>=l.qty_ordered).map(l=>l.id)));
    for(const o of orders)for(const a of this.openAlerts(o.po_id))this.notify('alert:'+a.id,a.id,a.title);
    const complete=orders.length&&orders.every(o=>this.lines(o.po_id).every(l=>l.qty_received+(l.qty_closed_short||0)>=l.qty_ordered));
    if(complete&&this.run()?.status!=='received'){
      this.setSetting('ap_finished_sim',this.clock());this.q.run("UPDATE ap_run SET status='received'");this.log('received',null,'三张接管 PO 已完成收货；待质检及客户影响跟进独立保留。');
    }
  }
  decide(id,{choice,reason='',request_id}){
    this.setSimDate(this.clock().slice(0,10));
    if(!['approve','reject','take','followup'].includes(choice)||!/^[-\w]{8,100}$/.test(request_id||''))throw Error('决定或请求编号无效。');
    const old=this.q.get('SELECT * FROM ap_decisions WHERE request_id=?',request_id);
    if(old){if(old.alert_id!==id||old.choice!==choice)throw Error('决定请求编号冲突。');return JSON.parse(old.result);}
    const a=this.q.get('SELECT * FROM alerts WHERE id=?',id),p=JSON.parse(a?.action_payload||'{}');
    if(!a||!this.q.get('SELECT po_id FROM ap_orders WHERE po_id=?',p.po_id))throw Error('待办不属于本次后台接管。');
    let result;
    if(choice==='reject')result=this.Engine.rejectAlert(id,reason);
    else if(choice==='followup')result=this.Engine.recordFollowup(id,{note:reason,nextDate:this.simDate(),complete:true});
    else{
      if(choice==='approve'&&a.action_type==='acknowledge'||choice==='take'&&a.action_type!=='acknowledge')throw Error('该事项需要不同的处理动作。');
      result=this.Engine.execAlert(id);
    }
    // Rejections preserve a structured human follow-up; no pretend acceptance/send.
    if(choice==='reject'&&!p.exception_id)this.addAlert({priority:a.priority,title:p.po_id+' 拒绝后待重新协商',source:'Background rejection follow-up',detail:reason,action:{type:'acknowledge',payload:{po_id:p.po_id,line_id:p.line_id,followup_kind:'renegotiation'}}});
    this.q.run('INSERT INTO ap_decisions VALUES(?,?,?,?)',request_id,id,choice,JSON.stringify(result));
    this.log('human_decision',p.po_id,`${choice}：${a.title}。${result.summary||''}`);
    this.reconcile();this.persist();return result;
  }
  retry(id){const j=this.q.get("SELECT * FROM ap_jobs WHERE id=? AND status='failed'",id);if(!j)throw Error('任务无需重试。');this.q.run("UPDATE ap_jobs SET status='queued',attempts=0,due_sim=? WHERE id=?",this.clock(),id);this.log('manual_retry',j.po_id,j.kind+' 已重新加入队列。');this.persist();}
  seen(){this.q.run('UPDATE ap_notifications SET seen_wall=? WHERE seen_wall IS NULL',this.now());this.persist();}
  state(){
    const run=this.run(),orders=this.q.all('SELECT * FROM ap_orders'),poIds=new Set(orders.map(o=>o.po_id));
    const board=this.Engine.tracking(),lines=board.lines.filter(l=>poIds.has(l.po_id));
    const jobs=this.q.all('SELECT * FROM ap_jobs ORDER BY due_sim,id').map(({payload,...j})=>j);
    const alerts=this.q.all("SELECT * FROM alerts WHERE status IN ('open','snoozed','in_progress')").filter(a=>poIds.has(JSON.parse(a.action_payload||'{}').po_id));
    return {service:{online:true,pid:process.pid,started_wall:this.startedAt,last_error:this.lastError,transport:'simulation',notification:'dashboard'},run:run?{...run,last_tick_wall:this.lastTickWall}:null,sim_time:this.clock(),orders,lines,alerts,jobs,notifications:this.q.all('SELECT * FROM ap_notifications ORDER BY created_wall DESC'),outbox:this.q.all('SELECT * FROM ap_outbox ORDER BY sent_wall,id'),logs:this.q.all('SELECT * FROM ap_log ORDER BY id DESC LIMIT 150')};
  }
}
