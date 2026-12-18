<script lang="ts">
  import MailList from '$lib/components/MailList.svelte';
  import type { PageProps } from './$types';

  let { data }: PageProps = $props();

  const unread = $derived(data.messages.filter((m) => m.unread).length);
</script>

<svelte:head>
  <title>Inbox · NanoMail</title>
</svelte:head>

<header class="topbar">
  <h1>
    Inbox
    <span class="count">
      {data.messages.length} {data.messages.length === 1 ? 'message' : 'messages'}{unread ? ` · ${unread} unread` : ''}
    </span>
  </h1>
  <a class="btn btn-primary" href="/compose">New message</a>
</header>

<div class="content">
  <MailList
    messages={data.messages}
    folder="inbox"
    emptyTitle="Your inbox is empty"
    emptyText="New mail delivered by OpenSMTPD appears here."
  />
</div>
