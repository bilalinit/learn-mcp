import type { Client } from "pg";

export const companies = { A: "Faisal Traders", B: "Decoy Distributors" };
type Sample = keyof typeof companies;
const catalog = [
  ["Oils","Cooking Oil 1L","Sunflower Oil 1L","Canola Oil 1L","Mustard Oil 1L","Olive Oil 250ml"],
  ["Grains","Basmati Rice 5kg","Sella Rice 5kg","Atta 5kg","Maida 2kg","Suji 1kg"],
  ["Condiments","Vinegar 500ml","Ketchup 500ml","Soy Sauce 250ml","Chilli Sauce 250ml","Rose Water 250ml"],
  ["Pulses","Masoor 1kg","Moong 1kg","Chana 1kg","Mash 1kg","Rajma 1kg"],
  ["Spices","Turmeric 100g","Cumin 100g","Chilli 100g","Salt 800g","Coriander 100g"],
  ["Beverages","Tea 250g","Green Tea 100g","Coffee 100g","Milk 1L","Mango Juice 1L"],
  ["Pantry","Sugar 1kg","Gur 1kg","Besan 1kg","Cornflour 250g","Vermicelli 200g"],
];
const brands = ["Mehran","Ravi","Khyber","Sutlej","Margalla","Safa","Chinar","Chenab","Bahar","Indus"];
const areas = ["Inbound","Oil A","Oil B","Rice","Pulses","Flour","Sauces","Spices","Tea","Dry goods","Quarantine","Dispatch"];
type Row = Record<string, string | number | boolean | null>;

// Column names and table names come only from the fixed rows below.
// Keep default values by naming only columns supplied by the fixture.
export async function insertDemo(c: Client, org: string, company: Sample) {
  const a = company === "A";
  const tag = a ? "FT" : "DECOY";
  const actor = "synthetic-" + tag;
  const state = (await c.query(`SELECT current_setting('app.tenant_id') tenant,
    to_char(now() at time zone 'Asia/Karachi','YYYY-MM-DD') AS business_day,
    exists(select from products where org_id=$1) or exists(select from suppliers where org_id=$1)
    or exists(select from company_settings where org_id=$1) or exists(select from customers where org_id=$1)
    or exists(select from storage_areas where org_id=$1) or exists(select from product_categories where org_id=$1)
    or exists(select from purchasing_budget_periods where org_id=$1) occupied`, [org])).rows[0];
  if (!org || state.tenant !== org || state.occupied || !Object.hasOwn(companies,company))
    throw Error("Requires a fresh, mapped demo tenant");
  const day = (offset:number) => new Date(Date.parse(state.business_day)+86400000*offset).toISOString().slice(0,10);
  const month = state.business_day.slice(0,7);
  async function add(table:string, rows:Row[]) {
    const keys = Object.keys(rows[0]);
    const values: unknown[] = [];
    const tuples=rows.map(row=>"("+[org,...keys.map(k=>row[k])].map(v=>"$"+values.push(v)).join(",")+")");
    const result=await c.query(`INSERT INTO public.${table}(org_id,${keys.join(",")}) VALUES ${tuples.join(",")}`,values);
    if(result.rowCount!==rows.length) throw Error("Incomplete fixture");
  }
  const series=(n:number)=>Array.from({length:n},(_,i)=>i+1);
  const ids=series(a?350:35);
  const product=(i:number)=>tag+"-"+String(i).padStart(3,"0");
  const supplier=(i:number)=>tag+"-S"+i;
  const lot=(i:number)=>tag+"-L"+i;
  const pack=(i:number)=>product(i)+"-case";
  const group=(i:number)=>i===350?0:Math.floor((i-1)%35/5);
  const unit=(i:number)=>[0,2].includes(group(i))?"Bottle":"Bag";
  const qty=(i:number)=>!a?77+i:i===1?480:i===6?50:i===11||i===350?0:i%17===0?6:120+i;
  const cost=a?100000:173000;
  const vendor=(i:number)=>supplier((i-1)%(a?25:5)+1);
  await add("product_categories",catalog.map(([name],i)=>({id:"cat"+i,name:tag+" "+name})));
  await add("storage_areas",areas.map((name,i)=>({id:"area"+i,name:tag+" "+name})));
  await add("suppliers",series(a?25:5).map(i=>({id:supplier(i),name:a&&i===1?"Established Oil Mills":a&&i===25?"New Spice Co":tag+" "+brands[i%10]+" Supply "+i,is_established:i!==25,established_by:i===25?null:actor,default_lead_time_days:2+i%8})));
  await add("customers",["Lahore Mart","Karachi Mart"].map((name,i)=>({id:tag+i,name:a?name:tag+" "+name})));
  await add("products",ids.map(i=>({id:product(i),sku:product(i),name:i===350?"FT Indus Cooking Oil 5L":tag+" "+brands[Math.floor((i-1)/35)]+" "+catalog[group(i)][1+(i-1)%5],category_id:"cat"+group(i),base_unit:unit(i),reorder_min_base_qty:36})));
  await add("product_packs",ids.flatMap(i=>[1,12].map(n=>({id:n===1?product(i)+"-each":pack(i),product_id:product(i),pack_name:n===1?unit(i):"Carton",base_unit_multiplier:n,is_default:n===1}))));
  await add("product_suppliers",ids.map(i=>({product_id:product(i),supplier_id:vendor(i),lead_time_days:2+i%8,last_unit_cost_paisa:i===1?cost:90000+i*1500})));
  await add("inventory_lots",ids.map(i=>({id:lot(i),product_id:product(i),supplier_id:vendor(i),storage_area_id:"area"+(i%12),supplier_batch_no:i===6?"L-4":tag+"-B"+i,expiry_date:day(i===1?20:180),physical_base_qty:qty(i),quarantined_base_qty:i===2?3:0})));
  await add("reservations",[{id:tag+"-hold",customer_id:tag+"0",product_id:product(ids.length),order_ref:tag+"-short",status:"open",requested_base_qty:a?12:7,created_by:actor}]);
  await add("quarantine_records",[{id:tag+"-damage",product_id:product(2),lot_id:lot(2),quarantined_base_qty:3,status:"open",reason:"Synthetic cracked bottles",reported_by:actor}]);
  const dispatch=a?5:2;
  await add("dispatches",[{id:tag+"-D",reference_no:tag+"-D",dispatched_by:actor,operation_id:tag+"-D"}]);
  await add("dispatch_lines",[{id:"sent",dispatch_id:tag+"-D",product_id:product(2),lot_id:lot(2),base_qty:dispatch,entered_qty:dispatch,pack_name_snapshot:"Bottle",pack_multiplier_snapshot:1}]);
  await add("stock_adjustments",[{id:"count",product_id:product(3),lot_id:lot(3),expected_before_base_qty:qty(3)+1,counted_after_base_qty:qty(3),expected_lot_version:1,expected_product_version:1,reason:"Synthetic recount",status:"approved",requested_by:actor,reviewed_by:actor+"-review",reviewed_at:day(0)}]);
  const move=(i:number,n:number,type:string,ref:string)=>({id:type+i,product_id:product(i),lot_id:lot(i),movement_type:type,base_qty_delta:n,entered_qty:Math.abs(n),pack_name_snapshot:unit(i),pack_multiplier_snapshot:1,reference_type:type,reference_id:ref,reason:"Synthetic history",actor_user_id:actor,operation_id:tag+type+i});
  await add("stock_movements",[
    ...ids.filter(i=>qty(i)>0).map(i=>move(i,qty(i)+(i===2?dispatch:i===3?1:i===1?-24:0),"opening_import",lot(i))),
    move(1,24,"receipt","receipt"),move(2,-dispatch,"dispatch",tag+"-D"),move(3,-1,"adjustment","count")]);

  const orders=[
    {id:a?"PO-100":"PO-OTHER",status:"placed",i:1,n:a?100:6},
    {id:tag+"-partial",status:"partially_received",i:1,n:4},
    {id:tag+"-pending",status:"pending_approval",i:1,n:120},
    {id:tag+"-draft",status:"draft",i:1,n:3},
    {id:tag+"-vinegar",status:"placed",i:11,n:2},
    ...series(a?27:1).map(n=>({id:tag+"-late"+n,status:"placed",i:n===14?39:n+11,n:1})),
  ];
  const headers=orders.map(({id,status,i,n})=>{
    const active=status==="placed"||status==="partially_received";
    const spent=status==="partially_received"?2*cost:0;
    return {id,status,supplier_id:vendor(i),supplier_is_established_snapshot:vendor(i)!==supplier(25),
      total_paisa:n*cost,committed_paisa:active?n*cost-spent:0,spent_paisa:spent,
      budget_period_month:active?month:null,placed_business_date:active?day(-3):null,
      placed_at:active?day(-3):null,expected_delivery_date:active?day(id.includes("-late")?-1:5):null,
      requires_owner_approval:status==="pending_approval",approval_reason:status==="pending_approval"?"Above routine limit":"",
      created_by:actor};
  });
  const committed=headers.reduce((s,h)=>s+h.committed_paisa,0);
  const spent=2*cost;
  const budget=committed+spent+(a?3000000:8100000);
  await add("company_settings",[{monthly_budget_paisa:budget,updated_by:actor}]);
  await add("purchasing_budget_periods",[{period_month:month,budget_limit_paisa:budget,committed_paisa:committed,spent_paisa:spent}]);
  await add("purchase_orders",headers);
  await add("purchase_order_lines",orders.map(({id,i,n,status})=>({id:id+"-line",purchase_order_id:id,product_id:product(i),pack_id:pack(i),pack_name_snapshot:"Carton",pack_multiplier_snapshot:12,ordered_pack_qty:n,ordered_base_qty:n*12,received_accepted_base_qty:status==="partially_received"?24:0,unit_pack_cost_paisa:cost,line_total_paisa:n*cost})));
  await add("goods_receipts",[{id:"receipt",purchase_order_id:tag+"-partial",received_by:actor,operation_id:tag+"receipt1",notes:"Synthetic delivery"}]);
  await add("goods_receipt_lines",[{id:"received",receipt_id:"receipt",po_line_id:tag+"-partial-line",product_id:product(1),lot_id:lot(1),accepted_base_qty:24,pack_name_snapshot:"Carton",pack_multiplier_snapshot:12,unit_pack_cost_paisa:cost,line_total_paisa:spent}]);
  return {products:ids.length,packs:ids.length*2,suppliers:a?25:5,areas:12,orders:orders.length,committed,spent,budget};
}
