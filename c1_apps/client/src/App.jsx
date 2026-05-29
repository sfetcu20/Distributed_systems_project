import { useState, useEffect, useRef } from 'react'

// C5 is exposed on port 5000 — the browser polls it directly.
// This works regardless of whether C1's WebSocket notification fires.
const C5_BASE = 'http://localhost:5000'

function App() {
  const [file,        setFile]        = useState(null)
  const [passphrase,  setPassphrase]  = useState('')
  const [mode,        setMode]        = useState('ECB')
  const [operation,   setOperation]   = useState('encrypt')
  const [status,      setStatus]      = useState(null)
  const [loading,     setLoading]     = useState(false)
  const [downloadUrl, setDownloadUrl] = useState(null)
  const wsRef   = useRef(null)
  const pollRef = useRef(null)

  useEffect(() => () => {
    wsRef.current?.close()
    clearInterval(pollRef.current)
  }, [])

  const markReady = (url) => {
    setDownloadUrl(url)
    setStatus({ type: 'ready', message: 'Processing complete — your image is ready.' })
    wsRef.current?.close()
    clearInterval(pollRef.current)
  }

  const watchJob = (jobId) => {
    const downloadUrl = `${C5_BASE}/api/images/${jobId}`

    /* ── Primary: poll C5 directly every 2 s ──────────────────────────────
       C5 returns 200 when the image exists in MySQL, 404 before it's ready.
       This is completely independent of C1's notification endpoint.         */
    pollRef.current = setInterval(async () => {
      try {
        const r = await fetch(downloadUrl, { method: 'HEAD' })
        if (r.ok) markReady(downloadUrl)
      } catch { /* network blip — keep polling */ }
    }, 2000)

    /* ── Bonus: WebSocket for instant delivery if C1 notification works ── */
    try {
      const ws = new WebSocket(`ws://${window.location.host}/ws`)
      wsRef.current = ws
      ws.onopen    = () => ws.send(JSON.stringify({ type: 'watch', jobId }))
      ws.onmessage = (evt) => {
        try {
          const msg = JSON.parse(evt.data)
          if (msg.type === 'job_ready' && msg.jobId === jobId) markReady(msg.downloadUrl)
        } catch { /* ignore */ }
      }
    } catch { /* WebSocket optional — poll covers it */ }
  }

  const handleSubmit = async (e) => {
    e.preventDefault()
    if (!file || !passphrase) return

    setLoading(true)
    setStatus(null)
    setDownloadUrl(null)
    wsRef.current?.close()
    clearInterval(pollRef.current)

    const formData = new FormData()
    formData.append('image',      file)
    formData.append('passphrase', passphrase)
    formData.append('mode',       mode)
    formData.append('operation',  operation)

    try {
      const res  = await fetch('/api/encrypt', { method: 'POST', body: formData })
      const data = await res.json()

      if (res.ok) {
        setStatus({
          type:    'success',
          message: `Job queued (${operation.toUpperCase()} · ${mode}). Waiting for result…`,
        })
        watchJob(data.jobId)
      } else {
        setStatus({ type: 'error', message: data.error || 'Server error' })
      }
    } catch {
      setStatus({ type: 'error', message: 'Could not reach server.' })
    } finally {
      setLoading(false)
    }
  }

  return (
    <div className="container">
      <h1>BMP Image Crypto</h1>
      <form onSubmit={handleSubmit} className="form">

        <div className="field">
          <label>BMP Image</label>
          <input
            type="file"
            accept=".bmp"
            onChange={(e) => setFile(e.target.files[0] ?? null)}
            required
          />
        </div>

        <div className="field">
          <label>Passphrase</label>
          <input
            type="password"
            value={passphrase}
            onChange={(e) => setPassphrase(e.target.value)}
            placeholder="Enter passphrase"
            required
          />
        </div>

        <div className="row">
          <div className="field">
            <label>Operation</label>
            <select value={operation} onChange={(e) => setOperation(e.target.value)}>
              <option value="encrypt">Encrypt</option>
              <option value="decrypt">Decrypt</option>
            </select>
          </div>
          <div className="field">
            <label>Mode</label>
            <select value={mode} onChange={(e) => setMode(e.target.value)}>
              <option value="ECB">ECB</option>
              <option value="CBC">CBC</option>
            </select>
          </div>
        </div>

        <button type="submit" disabled={loading}>
          {loading ? 'Sending…' : operation === 'encrypt' ? 'Encrypt' : 'Decrypt'}
        </button>
      </form>

      {status && (
        <div className={`status ${status.type}`}>
          {status.message}
          {downloadUrl && (
            <a
              className="download-link"
              href={downloadUrl}
              target="_blank"
              rel="noopener noreferrer"
            >
              Download processed image
            </a>
          )}
        </div>
      )}
    </div>
  )
}

export default App
