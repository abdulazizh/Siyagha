'use client'
import { useEffect, useMemo, useState } from 'react'
import { ipc, fmtIqd, perm, isPrivate } from '../lib/api'
import { PageHeader, LoadingState, ErrorState, EmptyState, Modal, useAsync } from '../lib/ui'
import Icon from '../lib/icons'

// The prototype lists four karats on the home page (18 / 21 / 22 / 24). The
// ledger stores 21 and 24 only, so 18 and 22 are shown as empty rows to keep
// the table identical to the model.
const HOME_KARATS = [18, 21, 22, 24]

// The POS keeps an unfinished sale in session storage. The prototype shows
// "متابعة البيع" while its cart still holds lines, so the dashboard mirrors it.
const POS_DRAFT_KEY = 'siyagha.pos.draft'

// Activity glyphs, taken from the prototype's activity-row symbol map.
const OPERATION_SYMBOLS = {
  SALE: 'scan',
  RECEIPT: 'box',
  OPENING_ITEMS: 'box',
  SCRAP: 'file',
  PURE_RECEIPT: 'file',
  MELT: 'file',
  SETTLEMENT: 'wallet',
  SUPPLIER_RETURN: 'return',
  ADJUSTMENT: 'audit',
  REVERSAL: 'return',
}

function hasSaleDraft(actorId) {
  if (typeof window === 'undefined' || !actorId) return false
  try {
    if (window.location.protocol === 'https:') return false
    const raw = window.sessionStorage.getItem(POS_DRAFT_KEY)
    if (!raw) return false
    const parsed = JSON.parse(raw)
    return Boolean(parsed && parsed.actorId === actorId && Array.isArray(parsed.lines) && parsed.lines.length > 0)
  } catch {
    return false
  }
}

// The prototype masks every figure in privacy mode; the unit stays beside the
// number in grams ("غ") and Iraqi dinar ("د.ع").
const counts = new Intl.NumberFormat('en-US')
const gramWeights = new Intl.NumberFormat('en-US', { minimumFractionDigits: 0, maximumFractionDigits: 3 })

function visibleNumber(value) {
  return isPrivate() ? '•••' : counts.format(value ?? 0)
}

function dashboardWeight(mg) {
  if (isPrivate()) return '•••'
  return mg == null || !Number.isFinite(Number(mg)) ? '—' : gramWeights.format(Number(mg) / 1000)
}

function WeightReading({ mg }) {
  const [whole, fraction] = dashboardWeight(mg).split('.')
  return (
    <span className="card-reading">
      <bdi dir="ltr">{whole}{fraction && <span className="weight-fraction">.{fraction}</span>}</bdi>
      <span>غرام</span>
    </span>
  )
}

function Grams({ mg }) {
  return <span className="measure"><bdi className="num">{dashboardWeight(mg)}</bdi> غ</span>
}

function Iq({ value }) {
  return <span className="measure"><bdi className="num">{fmtIqd(value, false)}</bdi> د.ع</span>
}

function clockTime(iso) {
  if (!iso) return ''
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return ''
  return String(date.getHours()).padStart(2, '0') + ':' + String(date.getMinutes()).padStart(2, '0')
}

// Enter or Space activates a clickable table row, like the model's rows.
function rowKeys(handler) {
  return event => {
    if (event.key !== 'Enter' && event.key !== ' ') return
    event.preventDefault()
    handler()
  }
}

export default function Dashboard({ actor, navigate }) {
  const dash = useAsync(() => ipc('reports', 'dashboard'), [])
  const auto = useAsync(() => (perm(actor, 'backup.manage') ? ipc('backup', 'autoStatus') : Promise.resolve(null)), [])
  const receiptDrafts = useAsync(() => (perm(actor, 'receipt.create') ? ipc('receiving', 'list', { status: 'DRAFT' }) : Promise.resolve([])), [])
  const [sort, setSort] = useState('default')
  const [saleDraft, setSaleDraft] = useState(false)
  const [modal, setModal] = useState(null)

  useEffect(() => { setSaleDraft(hasSaleDraft(actor && actor.id)) }, [actor && actor.id])

  const data = dash.data
  const masked = isPrivate()

  const categories = useMemo(() => {
    const list = [...((data && data.byCategory) || [])]
    const effective = masked ? 'name' : sort
    if (effective === 'weight') list.sort((a, b) => b.total.netMg - a.total.netMg)
    else if (effective === 'count') list.sort((a, b) => b.total.count - a.total.count)
    else if (effective === 'name') list.sort((a, b) => a.name.localeCompare(b.name, 'ar'))
    return list
  }, [data, sort, masked])

  if (dash.loading && !data) return <LoadingState label="جارٍ تحميل لوحة المحل…" />
  if (dash.error && !data) return <ErrorState error={dash.error} onRetry={dash.reload} />
  if (!data) return null

  const available = data.available || { count: 0, netMg: 0, grossMg: 0, otherMg: 0, byKarat: {} }
  const karatBuckets = available.byKarat || {}
  // Karat rows follow the settings-managed list delivered by the dashboard payload.
  const karatList = Array.isArray(data.karats) && data.karats.length ? data.karats : HOME_KARATS
  const grades = karatList.map(karat => {
    const bucket = karatBuckets[karat] || { count: 0, netMg: 0, grossMg: 0, otherMg: 0 }
    return { karat, count: bucket.count, netMg: bucket.netMg, grossMg: bucket.grossMg, otherMg: bucket.otherMg }
  })
  const salesKarat = (data.todaySales.byKarat || {})
  const soldPieces = Object.values(salesKarat).reduce((sum, bucket) => sum + (bucket?.count || 0), 0)
  const recent = (data.recentOperations || []).slice(0, 6)
  const receivedItems = (data.todayReceived && data.todayReceived.items) || []
  const receivedBatches = (data.todayReceived && data.todayReceived.batches) || []
  const receivedGrades = karatList.map(karat => {
    const row = receivedItems.find(item => Number(item.karat) === karat) || { count: 0, netMg: 0, grossMg: 0, otherMg: 0 }
    return { karat, count: row.count, netMg: row.netMg, grossMg: row.grossMg, otherMg: row.otherMg }
  })
  const held = data.held || { count: 0, netMg: 0 }

  const a = auto.data
  const lastLocal = (a && a.lastLocal) || data.backup?.lastLocal
  const lastExternal = (a && a.lastExternal) || data.backup?.lastExternal
  const backupWarn = (() => {
    if (a && a.lastError) return { tone: 'error', text: 'فشل النسخ التلقائي (' + a.lastError.scope + '): ' + a.lastError.message }
    if (lastLocal && Date.now() - new Date(lastLocal.createdAt).getTime() > 24 * 60 * 60 * 1000) return { tone: 'warn', text: 'آخر نسخة محلية سليمة أقدم من 24 ساعة.' }
    if (!lastExternal) return { tone: 'warn', text: 'لم تُضبط نسخة خارجية يومية بعد. اضبط مجلد وسيطاً خارجياً من شاشة الحماية.' }
    return null
  })()

  const hasReceiptDraft = Array.isArray(receiptDrafts.data) && receiptDrafts.data.length > 0
  const openGrade = karat => () => navigate('inventory', { karat: String(karat) })
  const openCategory = categoryId => () => navigate('inventory', { categoryId, status: 'AVAILABLE' })

  const opWhen = op => {
    const day = op.businessDate === data.businessDate ? 'اليوم' : (op.businessDate || '')
    const time = clockTime(op.postedAt)
    return (day ? day + ' ' : '') + time
  }

  return (
    <>
      <div className="home-page">
        <PageHeader
          title="دفتر المحل"
          actions={
            <>
              {perm(actor, 'sales.create') ? (
                <button type="button" className="btn btn-primary" onClick={() => navigate('sales', { tab: 'pos' })}>
                  <Icon name="scan" /> {saleDraft ? 'متابعة البيع' : 'بيع جديد'}
                </button>
              ) : null}
              {perm(actor, 'receipt.create') ? (
                <button type="button" className="btn btn-secondary" onClick={() => navigate('inventory', { tab: 'receive' })}>
                  <Icon name="box" /> {hasReceiptDraft ? 'متابعة الاستلام' : 'استلام ذهب'}
                </button>
              ) : null}
              <button type="button" className="btn btn-secondary" onClick={() => navigate('suppliers', { tab: 'settlement' })}>
                <Icon name="wallet" /> تسديد مورد
              </button>
              <button type="button" className="btn btn-secondary" onClick={() => navigate('stocktake')}>
                <Icon name="audit" /> {data.activeStocktake ? 'متابعة الجرد' : 'جرد المخزون'}
              </button>
            </>
          }
        />
        {data.activeStocktake ? (
          <div className="stocktake-lock" role="status">
            <span>الجرد مفتوح ({data.activeStocktake.number}) — العمليات المخزنية مجمّدة حتى إكماله أو إلغاؤه.</span>
            <button className="btn btn-secondary btn-sm" onClick={() => navigate('stocktake', { sessionId: data.activeStocktake.id })}>فتح الجرد</button>
          </div>
        ) : null}
        {backupWarn ? (
          <div className={'backup-banner tone-' + backupWarn.tone} role={backupWarn.tone === 'error' ? 'alert' : 'status'}>
            <strong>{backupWarn.tone === 'error' ? 'تنبيه النسخ:' : 'حماية البيانات:'}</strong>
            <span className="grow">{backupWarn.text}</span>
            {perm(actor, 'backup.manage') ? <button className="btn btn-secondary btn-sm" onClick={() => navigate('settings', { tab: 'backup' })}>شاشة الحماية</button> : null}
          </div>
        ) : null}

        <div className="overview">
          <button type="button" className="home-card available" aria-haspopup="dialog" onClick={() => setModal('balance')}>
            <span className="card-heading"><Icon name="gem" /><span>الإجمالي الكلي</span><Icon name="chev" /></span>
            <WeightReading mg={data.totalWithScrapMg} />
            <span className="card-context">
              <span>المتاح للبيع <Grams mg={available.netMg} /></span>
              <span>الكسر <Grams mg={data.scrapMg} /></span>
            </span>
            <span className="card-context card-karats">
              {karatList.map(karat => {
                const b = karatBuckets[karat] || { count: 0, netMg: 0 }
                return <span key={karat}>عيار {karat} <Grams mg={b.netMg} /></span>
              })}
            </span>
          </button>

          <button type="button" className="home-card day-sales" aria-haspopup="dialog" onClick={() => setModal('sales')}>
            <span className="card-heading"><Icon name="scan" /><span>مبيعات اليوم</span><Icon name="chev" /></span>
            <WeightReading mg={data.todaySales.totalWeightMg} />
            <span className="card-context">
              <span>القطع المباعة <bdi>{visibleNumber(soldPieces)}</bdi></span>
              <span><Iq value={data.todaySales.totalIqd} /></span>
            </span>
          </button>

          <button type="button" className="home-card day-receipts" aria-haspopup="dialog" onClick={() => setModal('received')}>
            <span className="card-heading"><Icon name="box" /><span>استلام اليوم</span><Icon name="chev" /></span>
            <WeightReading mg={data.receipts.weight} />
            <span className="card-context">
              <span>عدد القطع <bdi>{visibleNumber(data.receipts.pieces)}</bdi></span>
              <span>عدد الوجبات <bdi>{visibleNumber(data.receipts.batches)}</bdi></span>
            </span>
          </button>
        </div>

        <div className="home-panels">
          <section className="panel by-category">
            <div className="home-heading">
              <h2>المتاح حسب الصنف</h2>
              <select id="categorySort" className="select input-sm" aria-label="ترتيب الأصناف" value={sort}
                onChange={event => setSort(event.target.value)} disabled={masked}>
                <option value="default">ترتيب الأصناف</option>
                <option value="weight">الأثقل أولاً</option>
                <option value="count">الأكثر عدداً</option>
                <option value="name">أبجدياً</option>
              </select>
            </div>
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th scope="col">الصنف</th>
                    <th scope="col">القطع</th>
                    <th scope="col">الصافي (غ)</th>
                    <th aria-label="فتح"></th>
                  </tr>
                </thead>
                <tbody>
                  {categories.map(category => (
                    <tr key={category.id} className="clickrow" tabIndex={0} title={'عرض قطع الصنف ' + category.name}
                      onClick={openCategory(category.id)} onKeyDown={rowKeys(openCategory(category.id))}>
                      <td>{category.name}</td>
                      <td><bdi>{visibleNumber(category.total.count)}</bdi></td>
                      <td><bdi className="num">{dashboardWeight(category.total.netMg)}</bdi></td>
                      <td><Icon name="chev" /></td>
                    </tr>
                  ))}
                </tbody>
                <tfoot>
                  <tr className="clickrow category-total" tabIndex={0} title="عرض القطع المتاحة"
                    onClick={() => navigate('inventory', { status: 'AVAILABLE' })}
                    onKeyDown={rowKeys(() => navigate('inventory', { status: 'AVAILABLE' }))}>
                    <th scope="row">الإجمالي</th>
                    <td><bdi>{visibleNumber(available.count)}</bdi></td>
                    <td><bdi className="num">{dashboardWeight(available.netMg)}</bdi></td>
                    <td><Icon name="chev" /></td>
                  </tr>
                </tfoot>
              </table>
            </div>
          </section>

          <div className="assay-column">
            <section className="panel by-grade">
              <div className="home-heading">
                <h2>المتاح حسب العيار</h2>
                <button type="button" className="btn btn-ghost ghost" onClick={() => navigate('inventory', { status: 'AVAILABLE' })}>
                  المخزون <Icon name="chev" />
                </button>
              </div>
              <div className="table-wrap">
                <table className="table">
                  <thead>
                    <tr>
                      <th scope="col">العيار</th>
                      <th scope="col">القطع</th>
                      <th scope="col">الصافي (غ)</th>
                      <th scope="col">الإجمالي (غ)</th>
                      <th scope="col">الأحجار والأجزاء (غ)</th>
                      <th aria-label="فتح"></th>
                    </tr>
                  </thead>
                  <tbody>
                    {grades.map(grade => (
                      <tr key={grade.karat} className={grade.count ? 'clickrow' : undefined} tabIndex={grade.count ? 0 : undefined}
                        title={grade.count ? 'عرض قطع عيار ' + grade.karat : undefined}
                        onClick={grade.count ? openGrade(grade.karat) : undefined}
                        onKeyDown={grade.count ? rowKeys(openGrade(grade.karat)) : undefined}>
                        <td><span className="assay">عيار <bdi>{grade.karat}</bdi></span></td>
                        <td><bdi>{visibleNumber(grade.count)}</bdi></td>
                        <td><bdi className="num">{dashboardWeight(grade.netMg)}</bdi></td>
                        <td><bdi>{dashboardWeight(grade.grossMg)}</bdi></td>
                        <td><bdi>{dashboardWeight(grade.otherMg)}</bdi></td>
                        <td>{grade.count ? <Icon name="chev" /> : null}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <div className="grade-totals">
                <span>إجمالي القطع المتاحة <bdi>{visibleNumber(available.count)}</bdi></span>
                <span>صافي الوزن <Grams mg={available.netMg} /></span>
              </div>
            </section>

            <button type="button" className="panel pure-account" onClick={() => navigate('scrap')}>
              <span><Icon name="gem" /> الخالص عيار 24 <small>خارج الإجمالي</small></span>
              <strong><Grams mg={data.pure24Mg} /> <Icon name="chev" /></strong>
            </button>

            {held.count ? (
              <div className="panel grade-totals">
                <span>قيد المراجعة <bdi>{visibleNumber(held.count)}</bdi> قطعة</span>
                <Grams mg={held.netMg} />
              </div>
            ) : null}
          </div>
        </div>

        <section className="panel movement">
          <div className="home-heading">
            <h2>آخر الحركات</h2>
            <button type="button" className="btn btn-ghost ghost" onClick={() => navigate('reports', { tab: 'ledger' })}>
              كل الحركات <Icon name="chev" />
            </button>
          </div>
          <div className="desktop-history">
            {recent.length === 0 ? (
              <EmptyState title="لا توجد حركات مسجّلة" hint="ابدأ باستلام بضاعة أو إدخال مخزون افتتاحي." />
            ) : (
              <div className="table-wrap">
                <table className="table">
                  <thead>
                    <tr>
                      <th scope="col">العملية</th>
                      <th scope="col">المرجع</th>
                      <th scope="col">التوقيت</th>
                      <th scope="col">القطع</th>
                      <th scope="col">الوزن (غ)</th>
                      <th scope="col">المبلغ (د.ع)</th>
                      <th scope="col">الحالة</th>
                      <th aria-label="فتح"></th>
                    </tr>
                  </thead>
                  <tbody>
                    {recent.map(op => (
                      <tr key={op.id} className="clickrow" tabIndex={0}>
                        <td>{op.typeLabel}</td>
                        <td><span className="code-chip">{op.number}</span></td>
                        <td><bdi>{opWhen(op)}</bdi></td>
                        <td>{op.itemCount ? visibleNumber(Math.abs(op.itemCount)) : '—'}</td>
                        <td>{op.weightMg ? <bdi className="num">{dashboardWeight(op.weightMg)}</bdi> : '—'}</td>
                        <td>{op.cashIqd !== null && op.cashIqd !== undefined ? <bdi className="num">{fmtIqd(op.cashIqd, false)}</bdi> : '—'}</td>
                        <td>{op.status === 'REVERSED' ? 'معكوسة' : 'معتمدة'}</td>
                        <td><Icon name="chev" /></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
          <div className="activity-list">
            {recent.length === 0 ? (
              <EmptyState title="لا توجد حركات مسجّلة" hint="ابدأ باستلام بضاعة أو إدخال مخزون افتتاحي." />
            ) : recent.map(op => {
              const values = []
              if (op.itemCount || op.weightMg) values.push(<Grams key="weight" mg={op.weightMg} />)
              if (op.cashIqd !== null && op.cashIqd !== undefined && op.cashIqd !== 0) {
                values.push(<span key="cash"><bdi>{fmtIqd(op.cashIqd, false)}</bdi> د.ع</span>)
              }
              return (
                <button type="button" key={op.id} className="activity-row">
                  <span className={'activity-symbol' + (op.type === 'RECEIPT' ? ' received' : '')}>
                    <Icon name={OPERATION_SYMBOLS[op.type] || 'file'} />
                  </span>
                  <span className="activity-name">
                    <strong>{op.typeLabel}</strong>
                    <span><bdi>{op.number}</bdi><bdi>{opWhen(op)}</bdi></span>
                  </span>
                  <span className="activity-amount">
                    {values.length ? values : '—'}
                    <small>{op.status === 'REVERSED' ? 'معكوسة' : 'القطع ' + visibleNumber(Math.abs(op.itemCount || 0))}</small>
                  </span>
                  <Icon name="chev" />
                </button>
              )
            })}
          </div>
        </section>
      </div>

      <Modal open={modal === 'balance'} title="الإجمالي الكلي" onClose={() => setModal(null)}
        footer={
          <>
            <button type="button" className="btn btn-primary" onClick={() => { setModal(null); navigate('inventory', { status: 'AVAILABLE' }) }}>
              <Icon name="box" /> عرض القطع المتاحة
            </button>
            <button type="button" className="btn btn-secondary" onClick={() => { setModal(null); navigate('scrap') }}>
              <Icon name="gem" /> الكسر والخالص
            </button>
          </>
        }>
        <div className="between notice"><strong>الإجمالي الكلي</strong><Grams mg={data.totalWithScrapMg} /></div>
        <div className="between"><span>صافي المتاح للبيع</span><Grams mg={available.netMg} /></div>
        {karatList.map(karat => {
          const b = karatBuckets[karat] || { count: 0, netMg: 0 }
          if (!b.count && !b.netMg) return null
          return (
            <div className="between" key={karat}>
              <span>عيار {karat} <span className="muted">({visibleNumber(b.count)} قطعة)</span></span>
              <Grams mg={b.netMg} />
            </div>
          )
        })}
        <div className="between"><span>الكسر</span><Grams mg={data.scrapMg} /></div>
        {(data.scrapByKarat || []).map(row => (
          <div className="between" key={'scrap-' + row.karat}>
            <span className="muted">الكسر · عيار {row.karat}</span>
            <Grams mg={row.mg} />
          </div>
        ))}
        <div className="between"><span>الخالص خارج الإجمالي · عيار 24</span><Grams mg={data.pure24Mg} /></div>
      </Modal>

      <Modal open={modal === 'sales'} title="مبيعات اليوم" onClose={() => setModal(null)}
        footer={
          <button type="button" className="btn btn-secondary" onClick={() => { setModal(null); navigate('sales', { tab: 'history' }) }}>
            <Icon name="file" /> سجل المبيعات
          </button>
        }>
        <div className="between"><Grams mg={data.todaySales.totalWeightMg} /><Iq value={data.todaySales.totalIqd} /></div>
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th scope="col">العيار</th>
                <th scope="col">القطع</th>
                <th scope="col">الصافي (غ)</th>
              </tr>
            </thead>
            <tbody>
              {karatList.map(karat => {
                const bucket = salesKarat[karat] || { count: 0, weightMg: 0 }
                return (
                  <tr key={karat}>
                    <td>عيار {karat}</td>
                    <td><bdi>{visibleNumber(bucket.count)}</bdi></td>
                    <td><bdi className="num">{dashboardWeight(bucket.weightMg)}</bdi></td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
        <p className="muted">المبلغ الإجمالي أعلاه هو مجموع بيع اليوم؛ دفتر التطبيق لا يخزّن سعراً لكل قطعة، فلا يُقسم المبلغ على العيار.</p>
      </Modal>

      <Modal open={modal === 'received'} title="استلام اليوم" onClose={() => setModal(null)}
        footer={
          <button type="button" className="btn btn-secondary" onClick={() => { setModal(null); navigate('inventory', { tab: 'batches' }) }}>
            <Icon name="box" /> وجبات الاستلام
          </button>
        }>
        <div className="between"><span>صافي المستلم</span><Grams mg={data.receipts.weight} /></div>
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th scope="col">العيار</th>
                <th scope="col">القطع</th>
                <th scope="col">الصافي (غ)</th>
                <th scope="col">الإجمالي (غ)</th>
                <th scope="col">الأحجار والأجزاء (غ)</th>
              </tr>
            </thead>
            <tbody>
              {receivedGrades.map(row => (
                <tr key={row.karat}>
                  <td>عيار {row.karat}</td>
                  <td><bdi>{visibleNumber(row.count)}</bdi></td>
                  <td><bdi className="num">{dashboardWeight(row.netMg)}</bdi></td>
                  <td><bdi>{dashboardWeight(row.grossMg)}</bdi></td>
                  <td><bdi>{dashboardWeight(row.otherMg)}</bdi></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {receivedBatches.length === 0 ? (
          <EmptyState title="لم تُسجّل عمليات استلام اليوم" />
        ) : (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th scope="col">العملية</th>
                  <th scope="col">المرجع</th>
                  <th scope="col">المورد</th>
                  <th scope="col">التاريخ</th>
                  <th scope="col">القطع</th>
                  <th scope="col">الوزن (غ)</th>
                </tr>
              </thead>
              <tbody>
                {receivedBatches.map(batch => (
                  <tr key={batch.id}>
                    <td>استلام ذهب</td>
                    <td><span className="code-chip">{batch.number}</span></td>
                    <td>{batch.supplierName || '—'}</td>
                    <td><bdi>{batch.businessDate}</bdi></td>
                    <td><bdi>{visibleNumber(batch.pieces)}</bdi></td>
                    <td><bdi className="num">{dashboardWeight(batch.netMg)}</bdi></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Modal>
    </>
  )
}
