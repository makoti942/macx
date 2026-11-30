'use client';

import { useEffect } from 'react';
import { useRouter } from 'next/navigation';
import { Localize } from '@deriv-com/translations';
import { useAccumulatorTrading } from '../../hooks/use-accumulator-trading';
import { useDerivWSContext } from '@/components/custom/deriv-ws-provider';
import { useLogoSrc } from '@/components/custom/logo-src-provider';
import { Header } from '@/components/custom/header';
import { ThemeToggle } from '@/components/custom/theme-toggle';
import { Footer } from '@/components/custom/footer';
import { useAppTranslations } from '@/components/custom/i18n-provider';
import Link from 'next/link';
import { PositionsTable } from '@/components/custom/positions-table';
import { Button } from '@/components/ui/button';

const ACCUMULATOR_CONTRACT_TYPES = ['ACCU'] as const;

function getAccumulatorContractLabels(localize: (text: string) => string): Record<string, string> {
  return { ACCU: localize('Accumulator') };
}

export default function ReportsPage() {
  const logoSrc = useLogoSrc();
  const router = useRouter();
  const { localize } = useAppTranslations();
  const contractTypeLabels = getAccumulatorContractLabels(localize);
  const { ws, isConnected, isExhausted, auth } = useDerivWSContext();
  const { authState, accounts, activeAccount, login, signUp, logout, switchAccount } = auth;
  const trading = useAccumulatorTrading({ ws, isConnected, isExhausted, isAuthenticated: !!auth.wsUrl, onAuthWSFailed: auth.wsUrl ? auth.recoverWebSocket : undefined });

  useEffect(() => {
    if (authState === 'unauthenticated' || authState === 'error') router.replace('/');
  }, [authState, router]);

  if (authState !== 'authenticated') {
    return (
      <main className="flex min-h-dvh flex-col items-center justify-center bg-background">
        <div className="h-8 w-8 animate-spin rounded-full border-2 border-primary border-t-transparent" />
      </main>
    );
  }

  return (
    <main className="flex min-h-dvh flex-col bg-background">
      <Header
        authState={authState}
        accounts={accounts}
        activeAccount={activeAccount}
        onLogin={login}
        onSignUp={signUp}
        onLogout={logout}
        onSwitchAccount={switchAccount}
        logoSrc={logoSrc}
        actions={<ThemeToggle />}
      />
      <div className="mx-auto w-full max-w-7xl flex-1 px-3 py-4 pb-14 sm:px-4 sm:py-6">
        <Link href="/" className="mb-4 inline-flex items-center gap-1.5 text-sm text-muted-foreground hover:text-foreground">
          <span className="text-base leading-none">←</span>
          <span><Localize i18n_default_text="Back" /></span>
        </Link>
        <section aria-live="polite" className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border p-3 text-sm">
          <p className="text-muted-foreground">
            {trading.closedPositionsLoading
              ? localize('Loading closed trade history…')
              : trading.closedPositionsError
                ? localize('Could not load closed trade history: {{error}}', { error: trading.closedPositionsError })
                : localize('{{count}} closed accumulator trades loaded.', { count: trading.closedPositions.length })}
          </p>
          <Button type="button" variant="outline" size="sm" disabled={!isConnected || trading.closedPositionsLoading} onClick={() => void trading.refreshClosedPositions()}>
            {trading.closedPositionsLoading ? localize('Loading…') : localize('Refresh history')}
          </Button>
        </section>
        <PositionsTable
          openPositions={trading.openPositions.filter(p => (ACCUMULATOR_CONTRACT_TYPES as readonly string[]).includes(p.contract_type))}
          closedPositions={trading.closedPositions.filter(p => (ACCUMULATOR_CONTRACT_TYPES as readonly string[]).includes(p.contract_type))}
          onSell={trading.sellContract}
          sellingId={trading.sellingId}
          sellError={trading.sellError}
          onClearSellError={trading.clearSellError}
          contractTypeLabels={contractTypeLabels}
          className="mt-0"
        />
      </div>
      <div className="fixed bottom-0 left-0 right-0 bg-background/80 py-2 text-center backdrop-blur-sm"><Footer /></div>
    </main>
  );
}
