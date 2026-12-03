// Seeds synthetic, linked data. Refuses to run outside a sandbox, scratch org or Developer Edition.
// Developer Edition has only 5 MB of data storage: ~60 KB per account with the defaults, so stay under ~70 accounts.
SfxSeedData.Options o = new SfxSeedData.Options();
o.accounts = 50;
// o.contactsPerAccount = 3;
// o.opportunitiesPerAccount = 2;
// o.lineItemsPerOpportunity = 2;
// o.casesPerAccount = 2;
// o.leadsPerAccount = 2;
// o.files = true;
System.debug('Seed job: ' + SfxSeedData.run(o));
