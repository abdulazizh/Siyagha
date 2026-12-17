import {it,expect} from 'vitest'
import files from '../infrastructure/files.cjs'
import {mkdtemp,rm} from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import Excel from 'exceljs'
it('E2E-IMPORT: Arabic XLSX, leading zeroes and whole receipt validation',async()=>{
 const dir=await mkdtemp(path.join(os.tmpdir(),'siyagha-xlsx-'))
 try{
   const {rows,debt}=await files.sample(dir)
   expect(rows[2].code).toBe('000127')
   expect(debt).toBe('2.257')
   const file=path.join(dir,'receipt.xlsx')
   const book=new Excel.Workbook()
   await book.xlsx.readFile(file)
   for (const invalid of [18,22,{formula:'21',result:21}]) {
     book.worksheets[0].getCell('B2').value=invalid
     await book.xlsx.writeFile(file)
     await expect(files.readBook(file)).rejects.toThrow()
   }
 }finally{await rm(dir,{recursive:true,force:true})}
})
