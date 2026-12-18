<script lang="ts">
  import type { PageProps } from './$types';

  let { data, form }: PageProps = $props();

  const sections = [
    {
      key: 'blacklist',
      title: 'Blacklist',
      text: 'Mail from these addresses gets +8 points and goes to Junk.'
    },
    {
      key: 'greylist',
      title: 'Greylist',
      text: 'Mail from these addresses is delayed for 5 minutes on first contact.'
    },
    {
      key: 'whitelist',
      title: 'Whitelist',
      text: 'Mail from these addresses gets -8 points. Spam checks still run, so strong spam signals still apply.'
    }
  ] as const;

  const listOptions = [
    { value: 'blacklist', label: 'Blacklist' },
    { value: 'greylist', label: 'Greylist' },
    { value: 'whitelist', label: 'Whitelist' }
  ] as const;

  const notice = $derived(form && 'notice' in form ? form.notice : null);
  const error = $derived(form && 'error' in form ? form.error : null);
  const editTarget = $derived(form && 'edit' in form ? form.edit : null);
  const total = $derived(
    data.lists.blacklist.length + data.lists.greylist.length + data.lists.whitelist.length
  );
</script>

<svelte:head>
  <title>Sender lists · NanoMail</title>
</svelte:head>

<header class="topbar">
  <h1>
    Sender lists
    <span class="count">{total} {total === 1 ? 'address' : 'addresses'}</span>
  </h1>
</header>

<div class="content">
  {#if notice}
    <p class="alert alert-ok" style="margin-bottom: 14px">{notice}</p>
  {/if}
  {#if error}
    <p class="alert alert-error" style="margin-bottom: 14px">{error}</p>
  {/if}
  <p class="muted list-intro">
    These lists apply only to your mailbox. They match the sender address shown in a message. Changes apply to future mail.
  </p>

  <div class="sender-sections">
    <form class="sender-section sender-add" method="POST" action="?/add">
      <div class="sender-section-head">
        <h2>Add address</h2>
        <p class="muted">Add a new address to a sender list.</p>
      </div>
      <div class="sender-add-row">
        <label>
          Address
          <input class="input" name="address" type="email" placeholder="name@example.com" required />
        </label>
        <label>
          List
          <select class="input" name="list">
            {#each listOptions as option (option.value)}
              <option value={option.value}>{option.label}</option>
            {/each}
          </select>
        </label>
        <button class="btn btn-primary" type="submit">Add</button>
      </div>
    </form>

    {#each sections as section (section.key)}
      {@const entries = data.lists[section.key]}
      <section class="sender-section">
        <div class="sender-section-head">
          <h2>
            <span class="menu-dot {section.key}"></span>
            {section.title}
            <span class="count">{entries.length}</span>
          </h2>
          <p class="muted">{section.text}</p>
        </div>

        {#if entries.length === 0}
          <p class="sender-empty muted">No addresses in this list.</p>
        {:else}
          <div class="sender-entries">
            {#each entries as address (address)}
              <div class="sender-entry">
                <div class="sender-row">
                  <span class="sender-address">{address}</span>
                  <form method="POST" action="?/remove">
                    <input type="hidden" name="address" value={address} />
                    <button class="btn btn-danger btn-small" type="submit">Remove</button>
                  </form>
                </div>
                <details class="entry-edit" open={editTarget === address}>
                  <summary class="btn btn-small">Edit</summary>
                  <form class="entry-form" method="POST" action="?/edit">
                    <input type="hidden" name="oldAddress" value={address} />
                    <label>
                      Address
                      <input class="input" name="newAddress" type="email" value={address} required />
                    </label>
                    <label>
                      List
                      <select class="input" name="list">
                        {#each listOptions as option (option.value)}
                          <option value={option.value} selected={option.value === section.key}>
                            {option.label}
                          </option>
                        {/each}
                      </select>
                    </label>
                    <button class="btn btn-primary" type="submit">Save</button>
                  </form>
                </details>
              </div>
            {/each}
          </div>
        {/if}
      </section>
    {/each}
  </div>
</div>
