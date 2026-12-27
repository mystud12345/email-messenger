import { useCallback, useState } from 'react';
import ConnectForm from './components/ConnectForm.jsx';
import ChatsPlaceholder from './components/ChatsPlaceholder.jsx';

function App() {
  // Session is stored in memory only (React state), per spec.
  const [session, setSession] = useState(null);
  const [sessionNotice, setSessionNotice] = useState('');

  const handleSessionExpired = useCallback(() => {
    setSessionNotice('Сессия завершилась или сервер перезапустился. Данные текущего подключения больше недоступны — подключите почту заново.');
    setSession(null);
  }, []);

  function handleConnected(nextSession) {
    setSessionNotice('');
    setSession(nextSession);
  }

  if (!session) {
    return <ConnectForm onConnected={handleConnected} sessionNotice={sessionNotice} />;
  }

  return <ChatsPlaceholder session={session} onDisconnect={() => setSession(null)} onSessionExpired={handleSessionExpired} />;
}

export default App;
