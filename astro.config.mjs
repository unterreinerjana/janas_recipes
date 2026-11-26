import { defineConfig } from 'astro/config';
import remarkRecipe from './src/plugins/remark-recipe.mjs';

export default defineConfig({
//   output: 'hybrid',
  site: 'https://unterreinerjana.github.io',
  base: '/janas_recipes',
  markdown: {
    remarkPlugins: [remarkRecipe],
  },
});
