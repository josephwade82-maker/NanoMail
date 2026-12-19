<script lang="ts">
  import MailList from '#lib/components/MailList.svelte';
  import type { PageProps } from './$types';

  let { data }: PageProps = $props();

  const unread = $derived(data.messages.filter((m) => m.unread).length);
</script>

<svelte:head>
  <title>Inbox · NanoMail</title>
</svelte:head>

<header class="topbar">
  <div class="topbar-title">
    <h1>Inbox</h1>
    <span class="count">
      {data.messages.length} {data.messages.length === 1 ? 'message' : 'messages'}
    </span>
    {#if unread}
      <span class="count count-unread">{unread} unread</span>
    {/if}
  </div>
  <a class="btn btn-primary" href="/compose">New message</a>
</header>

<div class="content">
  <MailList
    messages={data.messages}
    folder="inbox"
    emptyTitle="Your inbox is quiet"
    emptyText="New messages will appear here when they arrive."
  />
</div>
