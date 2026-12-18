<script lang="ts">
  import MailList from '$lib/components/MailList.svelte';
  import type { PageProps } from './$types';

  let { data }: PageProps = $props();
</script>

<svelte:head>
  <title>Sent · NanoMail</title>
</svelte:head>

<header class="topbar">
  <h1>
    Sent
    <span class="count">{data.messages.length} {data.messages.length === 1 ? 'message' : 'messages'}</span>
  </h1>
  <a class="btn btn-primary" href="/compose">New message</a>
</header>

<div class="content">
  <MailList
    messages={data.messages}
    folder="sent"
    emptyTitle="No sent messages"
    emptyText="Messages you send from this webmail are saved here."
  />
</div>
