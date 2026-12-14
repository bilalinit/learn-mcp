import {locator} from "../src/db/billing-routing.ts";
import assert from "node:assert/strict";
const secret=crypto.randomUUID(),id="cs_test_"+crypto.randomUUID().replaceAll("-","");
const a=await locator(secret,"staging",id),value=await a.seal("company_a");
assert.equal(await a.open(value),"company_a");
await assert.rejects(a.seal("__billing_route_v1__"));
for(const b of [await locator(secret,"production",id),await locator(secret,"staging",id+"X"),await locator(crypto.randomUUID(),"staging",id)]) {
 assert.notEqual(a.hash,b.hash); await assert.rejects(b.open(value));
}
console.log("Route separation passed");