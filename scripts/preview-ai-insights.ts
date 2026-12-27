#!/usr/bin/env ts-node
/**
 * What the AI would say on Home for one user, right now. Reads their
 * numbers and asks the AI; saves nothing. The prompts it sent are written
 * next to the output so they can be read and tuned.
 *
 *   npx ts-node --transpile-only scripts/preview-ai-insights.ts <email> [out-dir]
 *
 * Needs SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY and GEMINI_API_KEY in backend/.env.
 */
import * as fs from 'fs'
import * as path from 'path'

// eslint-disable-next-line @typescript-eslint/no-require-imports
require('dotenv').config({ path: path.resolve(__dirname, '..', '.env') })

import 'reflect-metadata'
import { Global, Module } from '@nestjs/common'
import { NestFactory } from '@nestjs/core'
import { JobsService } from '../src/jobs/jobs.service'
import { createClient } from '@supabase/supabase-js'
import { AiInsightsGeneratorModule } from '../src/ai-insights/ai-insights.module'
import { AiInsightsGenerator } from '../src/ai-insights/ai-insights.generator'

/** Stands in for the job queue: nothing here may start or queue background work. */
@Global()
@Module({
  providers: [
    {
      provide: JobsService,
      // Handlers sign up at startup (harmless: nothing runs them); anything else isn't there.
      useValue: { register: () => undefined },
    },
  ],
  exports: [JobsService],
})
class NoJobsModule {}

@Module({ imports: [NoJobsModule, AiInsightsGeneratorModule] })
class PreviewModule {}

async function userIdFor(email: string): Promise<string> {
  const admin = createClient(process.env.SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!)
  for (let page = 1; page < 50; page++) {
    const { data, error } = await admin.auth.admin.listUsers({ page, perPage: 200 })
    if (error) throw error
    const found = data.users.find(u => u.email?.toLowerCase() === email.toLowerCase())
    if (found) return found.id
    if (data.users.length < 200) break
  }
  throw new Error(`No user with that email`)
}

async function main() {
  const email = process.argv[2]
  const outDir = process.argv[3] ?? process.cwd()
  if (!email) throw new Error('Usage: preview-ai-insights.ts <email> [out-dir]')
  const userId = await userIdFor(email)
  const app = await NestFactory.createApplicationContext(PreviewModule, { logger: ['error', 'warn'] })
  try {
    const started = Date.now()
    const result = await app.get(AiInsightsGenerator).generate(userId)
    const promptFile = path.join(outDir, 'ai-insights-prompts.txt')
    fs.writeFileSync(
      promptFile,
      result.prompts.map(p => `===== ${p.project} (${p.prompt.length} chars) =====\n${p.prompt}`).join('\n\n'),
    )
    console.log(JSON.stringify({ seconds: Math.round((Date.now() - started) / 1000), stable: result.stable, items: result.items }, null, 2))
    console.log(`Prompts: ${promptFile}`)
  } finally {
    await app.close()
  }
}

main().catch(err => {
  console.error(err)
  process.exit(1)
})
