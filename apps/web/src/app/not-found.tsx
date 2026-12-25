// Shown for an unknown address and for an event code that doesn't resolve
// (the event pages call notFound()), so the wording covers both.
export default function NotFound() {
  return (
    <main style={{ display: 'flex', justifyContent: 'center', alignItems: 'center', minHeight: '100vh', padding: '2rem', textAlign: 'center' }}>
      <div>
        <p style={{ fontSize: '3rem' }}>🔍</p>
        <h1 style={{ fontSize: '1.5rem', fontWeight: 800, color: 'var(--color-primary)', marginTop: '1rem' }}>
          Page Not Found
        </h1>
        <p style={{ color: '#4b5563', marginTop: '0.5rem' }}>
          The page or event you&apos;re looking for doesn&apos;t exist. The event may have been cancelled, or the address may be incorrect.
        </p>
        <p style={{ color: '#4b5563', fontSize: '0.875rem', marginTop: '0.5rem' }}>
          Check your event code and try again, or use Find your event above.
        </p>
      </div>
    </main>
  );
}
