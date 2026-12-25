import { useEffect, useState } from 'react'
import { createRoot } from 'react-dom/client'
import './style.css'

const money = new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR' })
const timestamp = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' })
const rupees = paise => money.format(paise / 100)
const label = value => value?.replaceAll('_', ' ') ?? '—'

async function request(path, options) {
  const response = await fetch(`/api/admin/dashboard/${path}`, {
    credentials: 'same-origin', ...options,
  })
  if (!response.ok) {
    const error = new Error('NODEVA could not complete this request. Try again.')
    error.status = response.status
    throw error
  }
  return response.status === 204 ? null : response.json()
}

function Reports() {
  const [tab, setTab] = useState('payments')
  const [source, setSource] = useState('razorpay')
  const [page, setPage] = useState(1)
  const [revision, setRevision] = useState(0)
  const [view, setView] = useState({ kind: 'loading' })
  const [authError, setAuthError] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const query = `${tab}?page=${page}&source=${source}`

  useEffect(() => {
    const controller = new AbortController()
    request(query, { signal: controller.signal }).then(result => {
      if (!controller.signal.aborted) setView({ kind: 'ready', ...result })
    }).catch(error => {
      if (controller.signal.aborted) return
      if ([401, 403].includes(error.status)) {
        setView({ kind: 'sign-in' })
        if (error.status === 403) setAuthError('This account does not have admin access.')
      } else setView({ kind: 'error', message: error.message })
    })
    return () => controller.abort()
  }, [query, revision])

  function reload() {
    setView({ kind: 'loading' })
    setRevision(current => current + 1)
  }

  function selectReport(report) {
    if (tab === report) return
    setTab(report)
    setPage(1)
    setView({ kind: 'loading' })
  }

  async function signIn(event) {
    event.preventDefault()
    const credentials = Object.fromEntries(new FormData(event.currentTarget))
    setSubmitting(true)
    setAuthError('')
    try {
      await request('login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Nodeva-Session': 'cookie' },
        body: JSON.stringify(credentials),
      })
      reload()
    } catch (error) {
      setAuthError({
        401: 'Check your email and password.',
        403: 'This account does not have admin access.',
        429: 'Too many sign-in attempts. Try again later.',
      }[error.status] ?? error.message)
    } finally {
      setSubmitting(false)
    }
  }

  async function signOut() {
    setSubmitting(true)
    setAuthError('')
    try {
      await request('logout', { method: 'POST' })
      setView({ kind: 'sign-in' })
    } catch (error) {
      if (error.status === 401) setView({ kind: 'sign-in' })
      else setAuthError(error.message)
    } finally {
      setSubmitting(false)
    }
  }

  return <>
    <header><div><strong>NODEVA</strong><span>Admin</span></div>
      {view.kind === 'ready' && <button onClick={signOut} disabled={submitting}>Sign out</button>}
    </header>
    {view.kind === 'sign-in' ? <main className="login">
      <h1>Admin sign-in</h1>
      <p>Sign in with an approved NODEVA account.</p>
      <form onSubmit={signIn}>
        <label>Email<input name="email" type="email" autoComplete="username" required /></label>
        <label>Password<input name="password" type="password" autoComplete="current-password" required /></label>
        {authError && <p role="alert">{authError}</p>}
        <button className="primary" disabled={submitting}>{submitting ? 'Signing in…' : 'Sign in'}</button>
      </form>
    </main> : <main className="reports">
      <h1>Activity and payments</h1>
      <nav aria-label="Reports">
        <button aria-pressed={tab === 'payments'} onClick={() => selectReport('payments')}>Payments</button>
        <button aria-pressed={tab === 'earnings'} onClick={() => selectReport('earnings')}>NODEVA earnings</button>
        <button aria-pressed={tab === 'sign-ins'} onClick={() => selectReport('sign-ins')}>Account sign-ins</button>
      </nav>
      {tab !== 'sign-ins' && <div className="filters">
        <label>Payment source <select value={source} onChange={event => { setSource(event.target.value); setPage(1); setView({ kind: 'loading' }) }}>
          <option value="razorpay">Razorpay</option>
          <option value="none">NODEVA test ledger</option>
        </select></label>
        <button onClick={reload}>Refresh</button>
      </div>}
      {tab === 'sign-ins' && <div className="filters">
        <p>Shows successful sign-ins and account creation since activity tracking was enabled.</p>
        <button onClick={reload}>Refresh</button>
      </div>}
      {authError && <p role="alert">{authError}</p>}
      {view.kind === 'loading' && <p role="status">Loading report…</p>}
      {view.kind === 'error' && <div role="alert">{view.message} <button onClick={reload}>Retry</button></div>}
      {view.kind === 'ready' && <>
        {tab === 'payments' && (view.rows.length ? <Payments rows={view.rows} /> : <p>No payments for this source.</p>)}
        {tab === 'earnings' && <Earnings report={view} source={source} />}
        {tab === 'sign-ins' && (view.rows.length ? <SignIns rows={view.rows} /> : <p>No sign-ins found.</p>)}
        <div className="pagination">
          <button disabled={page < 2} onClick={() => { setPage(page - 1); setView({ kind: 'loading' }) }}>Previous</button>
          <span>Page {page}</span>
          <button disabled={!view.has_more} onClick={() => { setPage(page + 1); setView({ kind: 'loading' }) }}>Next</button>
        </div>
      </>}
    </main>}
  </>
}

function Earnings({ report, source }) {
  return <>
    <section className="earnings-total" aria-labelledby="earnings-total">
      <h2 id="earnings-total">Total NODEVA earnings</h2>
      <strong>{rupees(report.total_paise)}</strong>
      <p>All-time platform fees · {source === 'none' ? 'Test ledger' : 'Razorpay'}</p>
    </section>
    {report.rows.length === 0 ? <p>No platform fees for this source.</p> : <div className="table-wrap">
      <table aria-label="NODEVA earnings">
        <thead><tr><th>Credited</th><th>Renter</th><th>Payment amount</th><th>NODEVA fee</th></tr></thead>
        <tbody>{report.rows.map(row => <tr key={row.payment_id}>
          <td>{timestamp.format(new Date(row.credited_at))}</td>
          <td>{row.renter_name}<small>{row.payment_id}</small></td>
          <td>{rupees(row.amount_paise)}</td>
          <td>{rupees(row.fee_paise)}</td>
        </tr>)}</tbody>
      </table>
    </div>}
  </>
}

function Payments({ rows }) {
  return <div className="table-wrap"><table aria-label="Payments">
    <thead><tr>{['Initiated', 'Renter', 'Provider', 'Payment amount', 'Provider credit', 'NODEVA fee', 'Refund', 'Status'].map(title => <th key={title}>{title}</th>)}</tr></thead>
    <tbody>{rows.map(row => <tr key={row.payment_id}>
      <td>{timestamp.format(new Date(row.created_at))}<small>{row.payment_id}</small></td>
      <td>{row.renter_name}<small>{row.renter_email}</small></td>
      <td>{row.provider_name ?? '—'}<small>{row.provider_email}</small></td>
      <td>{rupees(row.amount_paise)}</td>
      <td>{rupees(row.provider_paise)}</td>
      <td>{rupees(row.fee_paise)}</td>
      <td>{rupees(row.refund_paise)}{row.refund_request_status && <small>{label(row.refund_request_status)}</small>}</td>
      <td><span className="status">{label(row.status)}</span><small>{label(row.booking_status)}</small></td>
    </tr>)}</tbody>
  </table></div>
}

function SignIns({ rows }) {
  return <div className="table-wrap"><table aria-label="Account sign-ins">
    <thead><tr><th>Time</th><th>Account</th><th>Event</th></tr></thead>
    <tbody>{rows.map(row => <tr key={row.sign_in_id}>
      <td>{timestamp.format(new Date(row.occurred_at))}</td>
      <td>{row.display_name}<small>{row.email}</small><small>{row.user_id}</small></td>
      <td>{{ signup: 'Account created', login: 'Signed in', admin_login: 'Admin sign-in' }[row.event]}</td>
    </tr>)}</tbody>
  </table></div>
}

createRoot(document.getElementById('root')).render(<Reports />)
