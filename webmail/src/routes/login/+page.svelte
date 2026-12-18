<script lang="ts">
  import type { PageProps } from './$types';

  let { data }: PageProps = $props();

  const errorText = $derived(
    data.error === 'not_configured'
      ? 'Forgejo OAuth is not configured on the server yet.'
      : data.error === 'denied'
        ? 'Access was denied on Forgejo.'
        : data.error === 'state'
          ? 'The sign-in request expired. Please try again.'
          : data.error === 'no_mailbox'
            ? 'Your Forgejo account does not have a mailbox on this server. Ask the administrator to provision a mailbox.'
            : data.error
              ? 'Sign-in failed. Please try again.'
              : null
  );
</script>

<svelte:head>
  <title>Sign in · NanoMail</title>
</svelte:head>

<main class="login-page">
  <section class="login-card">
    <div class="brand-mark" aria-hidden="true">
      <svg width="28" height="28" viewBox="0 0 24 24" fill="none">
        <rect x="3" y="5" width="18" height="14" rx="3" stroke="currentColor" stroke-width="2" />
        <path d="M4 7.5l8 5.5 8-5.5" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" />
      </svg>
    </div>
    <h1>NanoMail</h1>
    <p class="subtitle">Webmail for @{data.domain}</p>

    {#if errorText}
      <p class="alert alert-error">{errorText}</p>
    {/if}

    {#if data.oauthReady}
      <a class="btn btn-primary btn-block" href="/auth/login">Sign in with Forgejo</a>
    {:else}
      <div class="alert alert-warn">
        Set <code>FORGEJO_URL</code>, <code>FORGEJO_CLIENT_ID</code>, <code>FORGEJO_CLIENT_SECRET</code>
        and <code>SESSION_SECRET</code> to enable Forgejo sign-in.
      </div>
      <button class="btn btn-primary btn-block" type="button" disabled>Sign in with Forgejo</button>
    {/if}

    <p class="hint">
      {#if data.forgejo}
        You will be sent to {data.forgejo} to approve access with your Forgejo account.
      {:else}
        Sign-in uses OAuth2 with your Forgejo account.
      {/if}
    </p>
  </section>
  <footer class="login-footer">OpenSMTPD · RSPAMD · Svelte · Alpine Linux</footer>
</main>
