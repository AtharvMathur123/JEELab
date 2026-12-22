import { useState } from 'react';
import { Navigate, Route, Routes } from 'react-router-dom';
import { AuthModal, type AuthMode } from './components/AuthModal';
import { Header } from './components/Header';
import { useSession } from './lib/hooks';
import { ThemeProvider } from './lib/theme';
import { DashboardPage } from './pages/DashboardPage';
import { MockTestPlayerPage } from './pages/MockTestPlayerPage';
import { MockTestsPage } from './pages/MockTestsPage';
import { PracticeArenaPage } from './pages/PracticeArenaPage';
import { ReviewQueuePage } from './pages/ReviewQueuePage';

export function App() {
  const sessionQuery = useSession();
  const [authModalOpen, setAuthModalOpen] = useState(false);
  const [authMode, setAuthMode] = useState<AuthMode>('login');

  const handleOpenAuth = (mode: AuthMode) => {
    setAuthMode(mode);
    setAuthModalOpen(true);
  };

  return (
    <ThemeProvider>
      <div className="min-h-dvh bg-slate-50 text-slate-900 dark:bg-slate-950 dark:text-slate-100">
        <Header
          user={sessionQuery.data ?? null}
          isLoadingSession={sessionQuery.isLoading}
          onOpenAuth={handleOpenAuth}
        />

        <main className="mx-auto max-w-7xl px-4 py-6 sm:px-6">
          <Routes>
            <Route
              path="/"
              element={
                <DashboardPage
                  user={sessionQuery.data ?? null}
                  isLoadingSession={sessionQuery.isLoading}
                  onOpenAuth={handleOpenAuth}
                />
              }
            />
            <Route
              path="/practice"
              element={
                <PracticeArenaPage
                  user={sessionQuery.data ?? null}
                  onOpenAuth={handleOpenAuth}
                />
              }
            />
            <Route
              path="/tests"
              element={
                <MockTestsPage
                  user={sessionQuery.data ?? null}
                  onOpenAuth={handleOpenAuth}
                />
              }
            />
            <Route
              path="/tests/:testId"
              element={
                <MockTestPlayerPage
                  user={sessionQuery.data ?? null}
                  onOpenAuth={handleOpenAuth}
                />
              }
            />
            <Route
              path="/tests/:testId/attempts/:attemptId"
              element={
                <MockTestPlayerPage
                  user={sessionQuery.data ?? null}
                  onOpenAuth={handleOpenAuth}
                />
              }
            />
            <Route path="/review" element={<ReviewQueuePage />} />
            <Route path="*" element={<Navigate to="/" replace />} />
          </Routes>
        </main>

        <AuthModal
          open={authModalOpen}
          initialMode={authMode}
          onClose={() => setAuthModalOpen(false)}
        />
      </div>
    </ThemeProvider>
  );
}

export default App;
