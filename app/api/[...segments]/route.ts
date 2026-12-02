import { resolve } from 'node:path'
import { handleRequest } from '../../../lib/api'
import { SetlogStore } from '../../../lib/store'

export const runtime = 'nodejs'

let store: SetlogStore | undefined

function dispatch(request: Request) {
  store ??= new SetlogStore(resolve(/*turbopackIgnore: true*/ process.env.SETLOG_DATA_DIR ?? '.setlog-data'))
  return handleRequest(request, store)
}

export const GET = dispatch
export const POST = dispatch
