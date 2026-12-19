<script lang="ts">
  import type { PageProps } from './$types';

  let { data }: PageProps = $props();

  const errorText = $derived(
    data.error === 'not_configured'
      ? 'Sign-in is not set up yet. Ask your mail administrator to finish the configuration.'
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
  <div class="login-shell">
    <section class="login-hero">
      <a class="login-brand" href="/login">
        <span class="badge" aria-hidden="true">
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none">
            <rect x="3" y="5" width="18" height="14" rx="3" stroke="currentColor" stroke-width="2" />
            <path d="M4 7.5l8 5.5 8-5.5" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" />
          </svg>
        </span>
        NanoMail
      </a>
      <div class="login-copy">
        <h1>Your mail,<br />calm and clear.</h1>
        <p>Read, write, and keep spam out of your inbox on @{data.domain}.</p>
      </div>
      <p class="login-hero-footer">Private webmail for your own mail server.</p>
    </section>

    <section class="login-card">
      <div class="login-card-head">
        <h2>Welcome back</h2>
        <p class="subtitle">Webmail for @{data.domain}</p>
      </div>

      {#if errorText}
        <p class="alert alert-error">{errorText}</p>
      {/if}

      {#if data.oauthReady}
        <a class="btn btn-primary btn-block btn-large" href="/auth/login" data-sveltekit-reload>Sign in with Forgejo</a>
      {:else}
        <div class="alert alert-warn">
          Sign-in is not available yet. Ask your mail administrator to finish setting up Forgejo sign-in.
        </div>
        <button class="btn btn-primary btn-block btn-large" type="button" disabled>Sign in with Forgejo</button>
      {/if}

      <p class="hint">
        {#if data.forgejo}
          You will be sent to {data.forgejo} to approve access with your Forgejo account.
        {:else}
          Sign-in uses OAuth2 with your Forgejo account.
        {/if}
      </p>
      <p class="login-note">Your conversations stay on your own mail server.</p>
    </section>
  </div>
</main>
