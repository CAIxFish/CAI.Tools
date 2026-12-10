import { expect, it } from 'vitest'
import { convertDatabaseDraft } from '../../src/main/core/passwordVault/convertDatabaseDraft'
import { resolveEffectiveConnection } from '../../src/main/core/passwordVault/connectionFormat'

it('converts SQL Server key text using the actual catalog and omits the raw connection string' /**
 * Check that the original format is split into structured editable fields.
 * @returns No value.
 */, () => {
  expect(
    convertDatabaseDraft({
      secret: 'Server=demo.example,1433;Database=Orders;User Id=reader;Password=sample;',
      notes: 'Keep me'
    })
  ).toMatchObject({
    username: 'reader',
    password: 'sample',
    notes: 'Keep me',
    movedToNotes: false,
    connection: { engine: 'sqlserver', host: 'demo.example', port: '1433', database: 'Orders' }
  })
})

it('keeps an unrecognized key in notes and does not promote the legacy engine label into a database name' /**
 * Check legacy entry conversion and the connection-copy fallback.
 * @returns No value.
 */, () => {
  expect(
    convertDatabaseDraft({
      secret: 'opaque-fixture-token',
      url: 'demo.example:1433/SQL Server',
      username: 'reader',
      notes: 'Existing notes'
    })
  ).toMatchObject({
    username: 'reader',
    password: '',
    notes: 'Existing notes\n\n原密钥值\nopaque-fixture-token',
    movedToNotes: true,
    url: 'demo.example:1433',
    connection: { engine: 'sqlserver', database: '' }
  })
  expect(
    resolveEffectiveConnection({
      title: 'SQL Server',
      category: 'database',
      url: 'demo.example:1433/SQL Server'
    })
  ).toMatchObject({ engine: 'sqlserver', host: 'demo.example', database: '' })
  expect(() =>
    convertDatabaseDraft({ secret: 'opaque-fixture-token', notes: 'a'.repeat(8192) })
  ).toThrow('备注空间不足')
})
