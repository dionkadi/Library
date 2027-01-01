import { useState } from 'react';
import { BrowserRouter, Navigate, Route, Routes } from 'react-router-dom';
import { AuthPage } from './features/auth/AuthPage';

export function App() {
  const [user, setUser] = useState<{ id: string; username: string; role: string } | null>(null);

  return (
    <BrowserRouter>
      <Routes>
        <Route
          path="/login"
          element={user ? <Navigate to="/" replace /> : <AuthPage onAuthenticated={(u) => setUser({ id: u.id, username: u.username, role: u.role })} />}
        />
        <Route
          path="/"
          element={user ? <div>Library</div> : <Navigate to="/login" replace />}
        />
        <Route path="*" element={<Navigate to={user ? '/' : '/login'} replace />} />
      </Routes>
    </BrowserRouter>
  );
}
