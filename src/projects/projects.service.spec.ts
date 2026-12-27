// The service imports (via views) the encryption module, which validates the key at import time.
process.env.ENCRYPTION_KEY ??= '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'

import { ForbiddenException, NotFoundException } from '@nestjs/common'

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { ProjectsService } = require('./projects.service') as typeof import('./projects.service')

function make(overrides: { planLimits?: { assertCanAddProject: jest.Mock } } = {}) {
  const projectsRepository = {
    insert: jest.fn().mockResolvedValue({ data: { id: 'p1', name: 'Site', user_id: 'u1' }, error: null }),
    // A foreign id matches no row once scoped by user_id.
    update: jest.fn().mockResolvedValue({ data: null, error: { message: 'no rows' } }),
    delete: jest.fn().mockResolvedValue({ error: null }),
  }
  const connectionsRepository = {
    findTypesByUserId: jest.fn().mockResolvedValue({ data: [{ type: 'posthog' }], error: null }),
  }
  const viewsService = { createView: jest.fn().mockResolvedValue({}) }
  const planLimits = overrides.planLimits ?? { assertCanAddProject: jest.fn() }
  const svc = new ProjectsService(
    projectsRepository as never,
    connectionsRepository as never,
    viewsService as never,
    planLimits as never,
  )
  return { svc, projectsRepository, viewsService, planLimits }
}

describe('ProjectsService', () => {
  it('checks the plan before creating a project', async () => {
    const planLimits = {
      assertCanAddProject: jest.fn().mockRejectedValue(new ForbiddenException({ error: 'PLAN_LIMIT_REACHED' })),
    }
    const { svc, projectsRepository, viewsService } = make({ planLimits })
    await expect(svc.createProject({ name: 'Second' }, 'u1')).rejects.toBeInstanceOf(ForbiddenException)
    expect(projectsRepository.insert).not.toHaveBeenCalled()
    expect(viewsService.createView).not.toHaveBeenCalled()
  })

  it('creates the project for the signed-in user, with a normalised website', async () => {
    const { svc, projectsRepository, planLimits } = make()
    await svc.createProject({ name: 'Site', websiteUrl: ' example.com ' }, 'u1')
    expect(planLimits.assertCanAddProject).toHaveBeenCalledWith('u1')
    expect(projectsRepository.insert).toHaveBeenCalledWith({
      name: 'Site',
      user_id: 'u1',
      website_url: 'https://example.com',
    })
  })

  it('404s an update of another user’s project', async () => {
    const { svc, projectsRepository } = make()
    await expect(svc.updateProject('foreign', { name: 'x' }, 'u1')).rejects.toBeInstanceOf(NotFoundException)
    expect(projectsRepository.update).toHaveBeenCalledWith('foreign', 'u1', expect.any(Object))
  })

  it('deletes scoped by the signed-in user', async () => {
    const { svc, projectsRepository } = make()
    await svc.deleteProject('p1', 'u1')
    expect(projectsRepository.delete).toHaveBeenCalledWith('p1', 'u1')
  })
})
