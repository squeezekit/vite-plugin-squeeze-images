<script setup lang="ts">
import logo from '~/assets/logo.svg'

useHead({
  link: [{ rel: 'icon', href: logo }],
})
</script>

<template>
  <main>
    <img src="~/assets/photo.jpg" alt="Alias" />
    <img src="/public.jpg" alt="From public" />
  </main>
</template>
