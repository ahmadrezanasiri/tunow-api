export default function HomePage() {
  return (
    <main
      style={{
        minHeight: '100vh',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: '24px',
      }}>
      <div
        style={{
          backgroundColor: '#1C1217',
          border: '1.5px solid #2E1F26',
          borderRadius: '16px',
          padding: '28px 32px',
          textAlign: 'center',
        }}>
        <div
          style={{
            display: 'inline-block',
            width: '10px',
            height: '10px',
            borderRadius: '50%',
            backgroundColor: '#F43F5E',
            marginRight: '10px',
            verticalAlign: 'middle',
          }}
        />
        <span style={{ fontSize: '18px', fontWeight: 700 }}>
          Tunow API Proxy — Online
        </span>
      </div>
    </main>
  );
}
