import { useState } from 'react';

export default function CallTester() {
  const [phone, setPhone] = useState('');
  const [name, setName] = useState('');
  const [loading, setLoading] = useState(false);
  const [result, setResult] = useState<any>(null);

  const handleCall = async () => {
    setLoading(true);
    try {
      const res = await fetch('/api/voice/test-call', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ phone, name }),
      });
      const data = await res.json();
      setResult(data);
    } catch (err) {
      setResult({ error: String(err) });
    }
    setLoading(false);
  };

  return (
    <div style={{ padding: '20px', maxWidth: '400px' }}>
      <h1>Heather Call Tester</h1>
      <input
        placeholder="Phone (+1234567890)"
        value={phone}
        onChange={(e) => setPhone(e.target.value)}
      />
      <input
        placeholder="Name"
        value={name}
        onChange={(e) => setName(e.target.value)}
      />
      <button onClick={handleCall} disabled={loading}>
        {loading ? 'Calling...' : 'Call & Verify'}
      </button>
      {result && <pre>{JSON.stringify(result, null, 2)}</pre>}
    </div>
  );
}