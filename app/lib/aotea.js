import seed from './aotea-data.js';
import * as db from './db.js';
const {q}=db;
export function loadAotea(){
  db.resetDb(); // only the in-memory, isolated SQL.js database
  db.setSimDate('2026-06-17');
  db.setSetting('price_review_pct',5);
  db.setSetting('world','aotea');
  db.setSetting('sim_start','2026-06-17');
  for(const v of seed.VendorsV2){
    q.run(`INSERT INTO suppliers(id,name,currency_code,payment_terms_days,lead_months_air,lead_months_sea,country,is_pilot,lead_time_master,chase_after_days) VALUES(?,?,?,?,?,?,?,?,?,?)`,v.VendorAccount,v.VendorName,v.CurrencyCode,v.PaymentTermsDays,v.LeadMonthsAir,v.LeadMonthsSea,v.Country,1,Math.round(v.LeadMonthsAir*30),5);
    q.run('INSERT INTO supplier_stats(supplier_id) VALUES(?)',v.VendorAccount);
  }
  for(const c of seed.CustomersV3)q.run('INSERT INTO customers(id,name) VALUES(?,?)',c.CustomerAccount,c.OrganizationName);
  for(const s of seed.ReleasedProductsV2){
    const physical=seed.InventoryBatches.filter(b=>b.ItemNumber===s.ItemNumber).reduce((n,b)=>n+b.PhysicalQty,0);
    const onOrder=seed.PurchaseOrderHeadersV2.flatMap(p=>p.Lines).filter(l=>l.ItemNumber===s.ItemNumber).reduce((n,l)=>n+l.OrderedPurchaseQuantity,0);
    q.run(`INSERT INTO skus(sku,name,supplier_id,policy,price,cost,on_hand,on_order,reorder_point,max_level,moq,weekly_demand,lead_time_days,purch_currency,sales_price_nzd,coverage_group,is_pilot) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,s.ItemNumber,s.ProductName,s.PrimaryVendor,({BTO:'backorder',FCST:'forecast',MM:'minmax'})[s.CoverageGroup],s.SalesPriceNZD,s.PurchPrice,physical,onOrder,s.Min??0,s.Max??0,s.MOQ,s.AvgMonthlyDemand/4.33,Math.round(s.LeadMonths*30),s.PurchCurrency,s.SalesPriceNZD,s.CoverageGroup,1);
  }
  for(const b of seed.InventoryBatches)q.run(`INSERT INTO inventory_batches(sku,batch_number,expiry_date,physical_qty,reserved,qa_status,note) VALUES(?,?,?,?,?,'Released',?)`,b.ItemNumber,b.BatchNumber,b.ExpiryDate,b.PhysicalQty,b.Reserved,b.Note??null);
  for(const a of seed.SalesPriceAgreements)q.run('INSERT INTO sku_price_agreements(sku,price) VALUES(?,?)',a.ItemNumber,a.Price);
  for(const p of seed.PurchaseOrderHeadersV2){
    q.run('INSERT INTO purchase_orders(id,supplier_id,created_at,source,status) VALUES(?,?,?,?,?)',p.PurchaseOrderNumber,p.OrderVendorAccountNumber,p.SentDate,p.LinkedSO?'bto':'mrp','open');
    p.Lines.forEach((l,i)=>{const eta=l.ConfirmedDeliveryDate||l.PlannedDeliveryDate;
      q.run(`INSERT INTO po_lines(po_id,line_no,sku,qty_ordered,qty_confirmed,promise_date,original_promise,status,purch_price,purch_currency,last_supplier_touch) VALUES(?,?,?,?,?,?,?,?,?,?,?)`,p.PurchaseOrderNumber,i+1,l.ItemNumber,l.OrderedPurchaseQuantity,p.Status==='Confirmed'?l.OrderedPurchaseQuantity:0,eta,eta,p.Status==='Confirmed'?'confirmed':'ordered',l.PurchasePrice,seed.VendorsV2.find(v=>v.VendorAccount===p.OrderVendorAccountNumber).CurrencyCode,p.ConfirmedDate);
    });
  }
  for(const s of seed.SalesOrderHeadersV2){
    q.run('INSERT INTO sales_orders(id,customer_id,status) VALUES(?,?,?)',s.SalesOrderNumber,s.OrderingCustomerAccountNumber,s.SalesOrderStatus);
    for(const l of s.Lines)q.run(`INSERT INTO so_lines(so_id,sku,qty,price,requested_date,status,po_linked,linked_po) VALUES(?,?,?,?,?,'open',?,?)`,s.SalesOrderNumber,l.ItemNumber,l.OrderedSalesQuantity,l.SalesPrice,s.RequestedShippingDate,l.LinkedPO?1:0,l.LinkedPO??null);
  }
}
