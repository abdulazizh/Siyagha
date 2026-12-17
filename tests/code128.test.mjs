import {it,expect} from 'vitest'
import zxing from '@zxing/library'
import files from '../infrastructure/files.cjs'
it('E2E-PRINT: independent decoding of the generated Code 128 bars',()=>{
 for(const id of ['GL000125','000127']){
  const svg=files.barcode(id)
  const bits=new zxing.BitArray(Number(svg.match(/width="(\d+)px/)[1]))
  const start=Number(svg.match(/translate\((\d+),/)[1])
  for(const [,x,width] of svg.split('<g ')[1].matchAll(/<rect x="(\d+)" y="0" width="(\d+)"/g)) {
    for(let n=0;n<Number(width);n++)bits.set(start+Number(x)+n)
  }
  expect(new zxing.Code128Reader().decodeRow(0,bits,null).getText()).toBe(id)
 }
})
