// Added synthetic logistics/warehouse documents. None are original screenshot evidence.
import seed from './aotea-data.js';
const evt=(kind,day,po,sku,qty,shipment,suffix='')=>{
 const order=seed.PurchaseOrderHeadersV2.find(p=>p.PurchaseOrderNumber===po),line=order.Lines.findIndex(l=>l.ItemNumber===sku)+1;
 const source=`SIM-${kind.toUpperCase()}-${shipment}-${day.slice(5).replace('-','')}${suffix}`;
 return {id:`${source}-${line}`,kind,source_ref:source,shipment_id:shipment,po_id:po,line_no:line,sku,supplier_id:order.OrderVendorAccountNumber,qty,occurred_on:day,...(kind==='receipt'?{batch_number:`SIM-B-${shipment}-${line}${suffix}`,expiry_date:'2028-12-31'}:{})};
};
const E=evt;
export const fulfillmentStages=[
 {date:'2026-06-19',title:'Saxondale 首批发货',note:'SX-FR20 发货 200 / 350。货在途，到仓与收货仍为 0。',events:[E('dispatch','2026-06-19','PO-26047','SX-FR20',200,'SX-FR-A')]},
 {date:'2026-06-24',title:'Saxondale 首批到仓',note:'200 件实际到仓，尚未录入仓库收货。剩余 150 件未发货。',events:[E('arrival','2026-06-24','PO-26047','SX-FR20',200,'SX-FR-A')]},
 {date:'2026-06-25',title:'Saxondale 首批入账',note:'正式收货 200 / 350，状态变为部分收货，待收 150。新批次待质检。',events:[E('receipt','2026-06-25','PO-26047','SX-FR20',200,'SX-FR-A')]},
 {date:'2026-06-26',title:'其余五条采购行发货',note:'五条采购行收到独立发货证据；同一 PO 的不同 item 按行追踪。',events:[E('dispatch','2026-06-26','PO-26046','SX-HP29',3000,'SX-HP29-A'),E('dispatch','2026-06-26','PO-26045','HX-IR41',400,'HX-IR-A'),E('dispatch','2026-06-26','PO-26048','HX-CA16',500,'HX-MULTI-A'),E('dispatch','2026-06-26','PO-26048','HX-GK08',400,'HX-MULTI-A'),E('dispatch','2026-06-26','PO-26041','BW-EP40',7000,'BW-EP-A')]},
 {date:'2026-06-27',title:'SX-HP29 到仓并收齐',note:'3,000 件到仓、收货两份单据分别入账。已收齐行继续保留在看板。',events:[E('arrival','2026-06-27','PO-26046','SX-HP29',3000,'SX-HP29-A'),E('receipt','2026-06-27','PO-26046','SX-HP29',3000,'SX-HP29-A')]},
 {date:'2026-06-30',title:'涨价订单到仓并收齐',note:'HX-IR41 收齐 400 件，单价保持已批准的 USD 26.40。',events:[E('arrival','2026-06-30','PO-26045','HX-IR41',400,'HX-IR-A'),E('receipt','2026-06-30','PO-26045','HX-IR41',400,'HX-IR-A')]},
 {date:'2026-07-01',title:'同一 PO，两种收货状态',note:'PO-26048：HX-CA16 到仓 500、收货 300；HX-GK08 到仓并收齐 400。整张 PO 仍未收齐。',events:[E('arrival','2026-07-01','PO-26048','HX-CA16',500,'HX-MULTI-A'),E('arrival','2026-07-01','PO-26048','HX-GK08',400,'HX-MULTI-A'),E('receipt','2026-07-01','PO-26048','HX-CA16',300,'HX-MULTI-A','-A'),E('receipt','2026-07-01','PO-26048','HX-GK08',400,'HX-MULTI-A')]},
 {date:'2026-07-03',title:'Saxondale 尾批发货',note:'SX-FR20 再发 150 件：累计发货 350，已收货仍是 200，尾批在途。',events:[E('dispatch','2026-07-03','PO-26047','SX-FR20',150,'SX-FR-B')]},
 {date:'2026-07-04',title:'补齐仓库入账与环氧胶收货',note:'HX-CA16 补记剩余 200，PO-26048 两行都收齐；BW-EP40 到仓并收齐 7,000。',events:[E('receipt','2026-07-04','PO-26048','HX-CA16',200,'HX-MULTI-A','-B'),E('arrival','2026-07-04','PO-26041','BW-EP40',7000,'BW-EP-A'),E('receipt','2026-07-04','PO-26041','BW-EP40',7000,'BW-EP-A')]},
 {date:'2026-07-08',title:'Saxondale 尾批到仓',note:'累计到仓已达 350，正式收货仍为 200；150 件等待仓库入账。',events:[E('arrival','2026-07-08','PO-26047','SX-FR20',150,'SX-FR-B')]},
 {date:'2026-07-09',title:'Saxondale 两批全部收齐',note:'收货量从 200 升至 350，待收归零；两批的实际日期分别保留。',events:[E('receipt','2026-07-09','PO-26047','SX-FR20',150,'SX-FR-B')]},
 {date:'2026-07-29',title:'硅酮密封胶发货',note:'SX-SL30 发货 8,000 件，等待实际到仓记录。',events:[E('dispatch','2026-07-29','PO-26044','SX-SL30',8000,'SX-SL30-A')]},
 {date:'2026-08-02',title:'硅酮密封胶到仓',note:'SX-SL30 到仓 8,000，仓库尚未入账。',events:[E('arrival','2026-08-02','PO-26044','SX-SL30',8000,'SX-SL30-A')]},
 {date:'2026-08-03',title:'硅酮密封胶收齐',note:'SX-SL30 收货完成；此时 7 / 8 条采购行已收齐。',events:[E('receipt','2026-08-03','PO-26044','SX-SL30',8000,'SX-SL30-A')]},
 {date:'2026-08-05',title:'延期调色机发货',note:'BW-TD100 的 2 台调色机开始发运；客户原需求和跟进事项仍保留。',events:[E('dispatch','2026-08-05','PO-26043','BW-TD100',2,'BW-TD-A')]},
 {date:'2026-08-10',title:'延期调色机到仓',note:'2 台调色机实际到仓，但尚未完成仓库收货。',events:[E('arrival','2026-08-10','PO-26043','BW-TD100',2,'BW-TD-A')]},
 {date:'2026-08-11',title:'全部采购行收齐',note:'8 / 8 条采购行全部收齐。新增批次仍待质检；客户延期跟进不因收齐而自动关闭。',events:[E('receipt','2026-08-11','PO-26043','BW-TD100',2,'BW-TD-A')]}
];
