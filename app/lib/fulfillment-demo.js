import {q,simDate,setSimDate,transaction} from './db.js';
import {buildTrackingState} from './tracking.js';
import {applyFulfillmentEvents} from './fulfillment.js';
import {fulfillmentStages} from './fulfillment-cases.js';
export function fulfillmentDemoState(){
 const history=q.all('SELECT step,title,sim_date FROM fulfillment_demo_steps ORDER BY step');
 const done=history.at(-1)?.step||0;
 return {done,total:fulfillmentStages.length,history,next:fulfillmentStages[done]||null};
}
export function trackingAtStep(step){
 const r=q.get('SELECT snapshot FROM fulfillment_demo_steps WHERE step=?',step);
 if(!r)throw Error('该履约步骤尚未执行。');return JSON.parse(r.snapshot);
}
export function runFulfillmentStep(expectedStep){
 const s=fulfillmentDemoState();
 if(!Number.isInteger(expectedStep)||expectedStep<1||expectedStep>s.total)throw Error('履约演示步骤无效。');
 if(expectedStep<=s.done)return {duplicate:true,step:expectedStep};
 if(expectedStep!==s.done+1)throw Error('请按顺序执行下一步。');
 const next=fulfillmentStages[s.done];
 return transaction(()=>{
  if(!s.done){
   const b=buildTrackingState();
   if(b.lines.length!==8||b.lines.some(l=>l.confirmation!=='confirmed')||b.lines.some(l=>l.open_alerts.some(a=>a.action_type.startsWith('approve_'))))throw Error('请先完成九步邮件确认演示，再开始履约。');
   if(b.lines.some(l=>l.qty_shipped||l.delivered_qty||l.received_qty)||q.get('SELECT id FROM fulfillment_events LIMIT 1'))throw Error('已有履约记录。请先导出，再通过“重置本轮演示”恢复初始数据。');
   q.run('INSERT INTO fulfillment_demo_steps(step,title,sim_date,snapshot) VALUES(0,?,?,?)','确认完成，尚未发运',simDate(),JSON.stringify(b));
  }
  if(simDate()>next.date)throw Error('当前模拟日已越过本步日期，请重置演示后按顺序运行。');
  setSimDate(next.date);
  const result=applyFulfillmentEvents(next.events);
  q.run('INSERT INTO fulfillment_demo_steps(step,title,sim_date,snapshot) VALUES(?,?,?,?)',expectedStep,next.title,simDate(),JSON.stringify(buildTrackingState()));
  return {step:expectedStep,result,duplicate:false};
 });
}
