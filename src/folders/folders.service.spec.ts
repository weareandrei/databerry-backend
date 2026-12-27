import { BadRequestException, NotFoundException } from '@nestjs/common'
import { FoldersService } from './folders.service'

function make(ownership: Record<string, jest.Mock>) {
  const repo = {
    insert: jest.fn().mockResolvedValue({ data: { id: 'f1', name: 'x', project_id: 'p1', user_id: 'u1' }, error: null }),
    findById: jest.fn().mockResolvedValue({ data: null, error: { message: 'no rows' } }),
    update: jest.fn().mockResolvedValue({ data: null, error: { message: 'no rows' } }),
  }
  return { svc: new FoldersService(repo as never, ownership as never), repo }
}

describe('FoldersService — ownership', () => {
  it("won't file a folder under another user's project", async () => {
    const { svc, repo } = make({
      assertProject: jest.fn().mockRejectedValue(new NotFoundException('Project not found')),
      assertFolder: jest.fn(),
    })
    await expect(svc.createFolder({ name: 'x', parentId: null, projectId: 'foreign' }, 'u1')).rejects.toBeInstanceOf(
      NotFoundException,
    )
    expect(repo.insert).not.toHaveBeenCalled()
  })

  it("won't nest it under a parent folder from a different project", async () => {
    const assertFolder = jest.fn().mockRejectedValue(new BadRequestException('Folder belongs to a different project'))
    const { svc, repo } = make({ assertProject: jest.fn(), assertFolder })
    await expect(svc.createFolder({ name: 'x', parentId: 'f9', projectId: 'p1' }, 'u1')).rejects.toBeInstanceOf(
      BadRequestException,
    )
    expect(assertFolder).toHaveBeenCalledWith('f9', 'u1', 'p1')
    expect(repo.insert).not.toHaveBeenCalled()
  })

  it("404s reading or renaming another user's folder", async () => {
    const { svc, repo } = make({})
    await expect(svc.getFolderById('foreign', 'u1')).rejects.toBeInstanceOf(NotFoundException)
    await expect(svc.updateFolder('foreign', { name: 'x' }, 'u1')).rejects.toBeInstanceOf(NotFoundException)
    expect(repo.findById).toHaveBeenCalledWith('foreign', 'u1')
    expect(repo.update).toHaveBeenCalledWith('foreign', 'u1', expect.any(Object))
  })
})
