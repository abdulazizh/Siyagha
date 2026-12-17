import {it,expect} from 'vitest'
import gold from '../core/gold.cjs'
const {grams,mg,batch,fixture}=gold
it('WGT-005 / E2E-BATCH rounds once and preserves 24',()=>{
 expect(batch(fixture)).toEqual({w21:2008n,w24:500n,debt:2257n})
 expect(batch(fixture.slice(0,2)).debt).toBe(1757n)
})
it('WGT-001 / exact display',()=>{
 expect(['145.900','145.090','145.009','145.000','0.001','0'].map(x=>grams(mg(x)))).toEqual(['145.9','145.09','145.009','145','0.001','0'])
 for(const x of ['1.0001','-1','1e3','NaN',''])expect(()=>mg(x)).toThrow()
})
it('REC-002 rejects incompatible items and duplicates',()=>{
 for (const change of [{k:18},{k:22},{code:'000127'},{other:'2'},{gross:'1.0004'}])
  expect(()=>batch([{...fixture[0],...change},...fixture.slice(1)])).toThrow()
})
