import { Controller, Get, Post, Req, UseGuards } from '@nestjs/common'
import { SupabaseAuthGuard } from '../auth/supabase-auth.guard'
import { AccountsService } from './accounts.service'
import { FirstStepsService } from './first-steps.service'

@Controller('accounts')
@UseGuards(SupabaseAuthGuard)
export class AccountsController {
  constructor(
    private readonly accountsService: AccountsService,
    private readonly firstSteps: FirstStepsService,
  ) {}

  @Get('me')
  getMe(@Req() req: any) {
    return this.accountsService.getOrCreateAccount(req.authUser.id)
  }

  /** What a new user has already done — the home page's getting-started list. */
  @Get('first-steps')
  getFirstSteps(@Req() req: any) {
    return this.firstSteps.get(req.authUser.id)
  }

  /**
   * Mark the user's onboarding as complete. Fired by /onboarding on
   * BOTH "Finish" and "Skip" — either way we never show the flow
   * again; the skip/finish distinction lives in PostHog events, not
   * DB state. Idempotent; returns the updated account row so the
   * client can refresh its local copy without a second GET.
   */
  @Post('me/onboarding-complete')
  completeOnboarding(@Req() req: any) {
    return this.accountsService.markOnboardingComplete(req.authUser.id)
  }

  /**
   * Retired (the trial starts through Stripe Checkout now). A no-op that
   * returns the account, for older app versions that still call it.
   */
  @Post('me/start-trial')
  startTrial(@Req() req: any) {
    return this.accountsService.startTrial(req.authUser.id)
  }
}
