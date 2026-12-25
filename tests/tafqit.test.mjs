import { describe, it, expect } from 'vitest'
import { amountWords, integerWords } from '../core/tafqit.cjs'

// تفقيط المبالغ بالدينار العراقي — المرجع: صياغة الفواتير اليدوية.
describe('tafqit — المبلغ كتابةً', () => {
  it('يقرأ الوحدات والجمع والصيغ الخاصة', () => {
    expect(amountWords(0)).toBe('صفر دينار عراقي')
    expect(amountWords(1)).toBe('دينار عراقي واحد')
    expect(amountWords(2)).toBe('ديناران عراقيان')
    expect(amountWords(3)).toBe('ثلاثة دنانير عراقية')
    expect(amountWords(10)).toBe('عشرة دنانير عراقية')
    expect(amountWords(11)).toBe('أحد عشر ديناراً عراقياً')
    expect(amountWords(21)).toBe('واحد وعشرون ديناراً عراقياً')
    expect(amountWords(100)).toBe('مائة دينار عراقي')
    expect(amountWords(101)).toBe('مائة وواحد دينار عراقي')
    expect(amountWords(200)).toBe('مائتان دينار عراقي')
    expect(amountWords(350)).toBe('ثلاثمائة وخمسون ديناراً عراقياً')
  })

  it('يقرأ الآلاف والملايين والمليارات', () => {
    expect(amountWords(1000)).toBe('ألف دينار عراقي')
    expect(amountWords(2000)).toBe('ألفان دينار عراقي')
    expect(amountWords(2500)).toBe('ألفان وخمسمائة دينار عراقي')
    expect(amountWords(10000)).toBe('عشرة آلاف دينار عراقي')
    expect(amountWords(11000)).toBe('أحد عشر ألف دينار عراقي')
    expect(amountWords(100000)).toBe('مائة ألف دينار عراقي')
    expect(amountWords(2850000)).toBe('مليونان وثمانمائة وخمسون ألف دينار عراقي')
    expect(amountWords(1000000000)).toBe('مليار دينار عراقي')
    expect(amountWords(3000000)).toBe('ثلاثة ملايين دينار عراقي')
  })

  it('يتعامل مع الكسور والسالب والمدخلات غير الصالحة', () => {
    expect(amountWords(1200.5)).toBe('ألف ومائتان دينار عراقي وخمسمائة فلس')
    expect(amountWords(-5)).toBe('سالب خمسة دنانير عراقية')
    expect(amountWords('')).toBe('')
    expect(amountWords('abc')).toBe('')
    expect(amountWords(null)).toBe('')
  })

  it('integerWords يغطي المجموعات المركبة', () => {
    expect(integerWords(999)).toBe('تسعمائة وتسعة وتسعون')
    expect(integerWords(815)).toBe('ثمانمائة وخمسة عشر')
    expect(integerWords(2001)).toBe('ألفان وواحد')
    expect(integerWords(1000001)).toBe('مليون وواحد')
  })
})
