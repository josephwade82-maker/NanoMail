<script lang="ts">
  import { untrack } from 'svelte';
  import type { PageProps } from './$types';

  let { data, form }: PageProps = $props();

  let to = $state(untrack(() => (form && 'to' in form ? form.to : data.to)));
  let cc = $state(untrack(() => (form && 'cc' in form ? form.cc : '')));
  let subject = $state(untrack(() => (form && 'subject' in form ? form.subject : data.subject)));
  let body = $state(untrack(() => (form && 'body' in form ? form.body : '')));

  const error = $derived(form && 'error' in form ? form.error : null);
  const sentTo = $derived(form && 'success' in form ? form.sentTo : null);
</script>

<svelte:head>
  <title>Compose · NanoMail</title>
</svelte:head>

<header class="topbar">
  <h1>New message</h1>
</header>

<div class="content">
  {#if sentTo}
    <p class="alert alert-ok" style="margin-bottom: 14px">Message sent to {sentTo}.</p>
  {/if}
  {#if error}
    <p class="alert alert-error" style="margin-bottom: 14px">{error}</p>
  {/if}

  <form class="form" method="POST">
    <div class="form-grid">
      <div class="form-row">
        <label for="to">To</label>
        <input
          id="to"
          class="input"
          name="to"
          type="text"
          placeholder="friend@example.org, other@example.net"
          autocomplete="off"
          bind:value={to}
        />
      </div>
      <div class="form-row">
        <label for="cc">Cc</label>
        <input
          id="cc"
          class="input"
          name="cc"
          type="text"
          placeholder="optional"
          autocomplete="off"
          bind:value={cc}
        />
      </div>
    </div>

    <div class="form-row">
      <label for="subject">Subject</label>
      <input
        id="subject"
        class="input"
        name="subject"
        type="text"
        placeholder="Subject"
        bind:value={subject}
      />
    </div>

    <div class="form-row">
      <label for="body">Message</label>
      <textarea id="body" class="field" name="body" placeholder="Write your message…" bind:value={body}
      ></textarea>
    </div>

    <div class="form-actions">
      <button class="btn btn-primary" type="submit">Send message</button>
      <span class="muted" style="font-size: 13px">Sent through OpenSMTPD as {data.user?.address ?? ''}</span>
    </div>
  </form>
</div>
