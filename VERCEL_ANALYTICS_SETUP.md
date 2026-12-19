# Vercel Web Analytics Setup

This project has been configured with Vercel Web Analytics.

## Current Implementation

### Package Installed
- `@vercel/analytics` has been added to package.json

### HTML Integration (Active)
The analytics script has been added to `index.html` using the inline script approach:
```html
<script>
  window.va = window.va || function () { (window.vaq = window.vaq || []).push(arguments); };
</script>
<script defer src="/_vercel/insights/script.js"></script>
```

This approach works for all deployment scenarios and will start tracking once deployed to Vercel.

## React Integration (Recommended)

For better integration with React/Vite projects, you can use the React component approach once the `src` directory is available:

### Step 1: Locate your main App component
Find `src/App.tsx` or the main component file in your React application.

### Step 2: Import the Analytics component
Add this import at the top of the file:
```typescript
import { Analytics } from '@vercel/analytics/react';
```

### Step 3: Add the Analytics component
Add the `<Analytics />` component to your app:

**Example for src/App.tsx:**
```typescript
import { Analytics } from '@vercel/analytics/react';

export default function App() {
  return (
    <div>
      <Analytics />
      {/* Your app content */}
    </div>
  );
}
```

**Example for src/main.tsx:**
```typescript
import React from 'react';
import ReactDOM from 'react-dom/client';
import { Analytics } from '@vercel/analytics/react';
import App from './App';

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
    <Analytics />
  </React.StrictMode>
);
```

### Step 4: Remove HTML script (optional)
Once the React component is integrated, you can optionally remove the script tags from `index.html` to avoid duplicate tracking, though having both won't cause issues as Vercel handles deduplication.

## Verification

After deploying to Vercel:

1. Visit your deployed site
2. Open browser DevTools (F12) → Network tab
3. Look for requests to `/_vercel/insights/view` or `/_vercel/insights/script.js`
4. Check the Vercel Analytics dashboard in your project settings

## Enable Analytics in Vercel Dashboard

**Important:** You must enable Web Analytics in your Vercel project dashboard:

1. Go to your project in Vercel dashboard
2. Navigate to Settings → Analytics
3. Click "Enable Web Analytics"
4. Deploy your project (the analytics routes are added after enabling)

## Resources

- [Vercel Analytics Documentation](https://vercel.com/docs/analytics)
- [Vercel Analytics Quickstart](https://vercel.com/docs/analytics/quickstart)
