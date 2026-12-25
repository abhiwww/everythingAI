/**
 * Demo seed script.
 * Populates a local PostgreSQL development database with visibly labelled sample data.
 * NEVER run this against production. Data is labelled "Demo data — not real".
 */

import { closeDatabase } from '../src/db/index.js';
import { transaction } from '../src/db/transaction.js';
import { config } from '../src/config.js';
import { v5 as uuid } from 'uuid';

const id = (key: string) => uuid('shopora.example.invalid/demo/' + key, uuid.URL);

async function main() {
  if (!['development', 'test'].includes(config.nodeEnv) || process.env.DEMO_MODE !== 'true' ||
      !process.env.DATABASE_URL || !['localhost', '127.0.0.1', '[::1]'].includes(new URL(process.env.DATABASE_URL).hostname)) {
    throw new Error('Requires explicit DEMO_MODE=true and a local development or test database.');
  }
  await transaction(async c => {
    // No usable credentials or live worker eligibility for examples.
    async function identity(slug: string, role: string) {
      const userId = id(slug);
      await c.query(`INSERT INTO users (id,email,password_hash,role,is_active)
        VALUES ($1,$2,'disabled',$3,false) ON CONFLICT (id) DO NOTHING`,
        [userId, slug + '@example.invalid', role]);
      return userId;
    }
    const customer = await identity('customer','customer');
    await c.query(`INSERT INTO addresses (id,user_id,label,street,area,city,pincode,is_default)
      VALUES ($1,$2,'Demo','123 Example Street','Indiranagar','Bengaluru','560038',true)
      ON CONFLICT (id) DO NOTHING`, [id('address'), customer]);
    for (const name of ['Cleaning','Driving','Gardening']) {
      const slug = name.toLowerCase();
      await c.query(`INSERT INTO service_categories (id,name,slug,description)
        VALUES ($1,$2,$3,'Demo category') ON CONFLICT (slug) DO NOTHING`, [id('category/'+slug),name,slug]);
      const user = await identity(slug,'provider');
      await c.query(`INSERT INTO provider_profiles (id,user_id,display_name,categories,service_areas,languages,rating_label)
        SELECT $1,$2,$3,ARRAY[id],ARRAY['Indiranagar'],ARRAY['English','Kannada'],'Demo only'
        FROM service_categories WHERE slug=$4 ON CONFLICT (id) DO NOTHING`,
        [id('profile/'+slug),user,'Demo provider — '+name,slug]);
    }
  });
  console.log('Demo fixtures ready. Accounts disabled, no real services.');
}

main().catch(() => { console.error('Demo seed failed. Check local database, migrations and demo settings.'); process.exitCode = 1; })
  .finally(closeDatabase);
