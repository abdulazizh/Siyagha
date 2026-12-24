'use strict'
const Excel=require('exceljs')
const {DOMImplementation,XMLSerializer}=require('@xmldom/xmldom')
const Barcode=require('jsbarcode')
const {mg,grams,batch,fixture}=require('../core/gold.cjs')
const assert=require('node:assert/strict')
const path=require('node:path')
const headings=['الباركود','العيار','الإجمالي (غ)','غير الذهب (غ)']
async function readBook(file){
  const book=new Excel.Workbook()
  await book.xlsx.readFile(file)
  assert.equal(book.worksheets.length,1)
  const sheet=book.worksheets[0]
  assert.deepEqual(sheet.getRow(1).values.slice(1),headings)
  const rows=[]
  sheet.eachRow((row,n)=>{
    if(n===1)return
    const values=row.values.slice(1)
    assert.equal(values.length,4)
    assert(values.every(x=>['string','number'].includes(typeof x)))
    const [code,k,gross,other]=values
    rows.push({code,k,gross,other})
  })
  const sums=batch(rows)
  return {rows:rows.map(r=>({...r,net:mg(r.gross)-mg(r.other)})),sums}
}
async function sample(dir){
  const file=path.join(dir,'receipt.xlsx')
  const book=new Excel.Workbook()
  const sheet=book.addWorksheet('الاستلام',{views:[{rightToLeft:true}]})
  sheet.addRow(headings)
  sheet.columns.forEach(c=>c.width=23)
  sheet.getColumn(1).numFmt='@'
  for(const r of fixture)sheet.addRow([r.code,r.k,r.gross,r.other])
  await book.xlsx.writeFile(file)
  const {rows,sums}=await readBook(file)
  assert.equal(rows[2].code,'000127')
  assert.equal(sums.debt,2257n)
  return {rows,debt:grams(sums.debt)}
}
function barcode(code){
  assert(/^[A-Z0-9]{1,16}$/.test(code))
  const doc=new DOMImplementation().createDocument('http://www.w3.org/2000/svg','svg',null)
  const svg=doc.documentElement
  Barcode(svg,code,{xmlDocument:doc,format:'CODE128',width:2,height:52,margin:22,displayValue:false})
  // Fill the whole barcode element box in printed and preview labels instead
  // of letterboxing the 268x96 viewBox; wider/taller bars scan far better.
  svg.setAttribute('preserveAspectRatio','none')
  return new XMLSerializer().serializeToString(svg)
}
module.exports={sample,readBook,barcode}
