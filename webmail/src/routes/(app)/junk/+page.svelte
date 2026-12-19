<script lang="ts">
  import MailList from '#lib/components/MailList.svelte';
  import type { PageProps } from './$types';

  let { data, form }: PageProps = $props();

  const unread = $derived(data.messages.filter((m) => m.unread).length);
</script>

<svelte:head>
  <title>Junk · NanoMail</title>
</svelte:head>

<header class="topbar">
  <h1>
    Junk
    <span class="count">
      {data.messages.length} {data.messages.length === 1 ? 'message' : 'messages'}{unread ? ` · ${unread} unread` : ''}
    </span>
  </h1>
  <a class="btn btn-primary" href="/compose">New message</a>
</header>

<div class="content">
  {#if form?.error}
    <p class="alert alert-error" style="margin-bottom: 14px">{form.error}</p>
  {/if}
  <p class="muted" style="margin: 0 0 14px; font-size: 13.5px">
    RSPAMD flagged these messages as spam. OpenSMTPD delivered them here instead of the inbox.
  </p>
  <MailList
    messages={data.messages}
    folder="junk"
    emptyTitle="No junk mail"
    emptyText="Messages flagged as spam by RSPAMD land here."
  />
</div>
