import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, waitFor, fireEvent } from '@testing-library/react'
import { BrowserRouter } from 'react-router-dom'
import '@testing-library/jest-dom'
import Welcome from '../../components/Welcome'
import { FriggProvider } from '../../hooks/useFrigg'

const mockNavigate = vi.fn()
vi.mock('react-router-dom', async () => {
  const actual = await vi.importActual('react-router-dom')
  return {
    ...actual,
    useNavigate: () => mockNavigate
  }
})

vi.mock('../../hooks/useSocket', () => ({
  useSocket: () => ({
    on: vi.fn(),
    emit: vi.fn()
  })
}))

const mockApi = {
  get: vi.fn(),
  post: vi.fn()
}
vi.mock('../../services/api', () => ({
  default: mockApi
}))

const TestWrapper = ({ children, friggContextValue }) => {
  return (
    <BrowserRouter>
      <FriggProvider>
        {children}
      </FriggProvider>
    </BrowserRouter>
  )
}

describe('Welcome Component - Repository Selection', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockNavigate.mockClear()
    
    mockApi.get.mockImplementation((url) => {
      switch (url) {
        case '/api/project/repositories':
          return Promise.resolve({
            data: {
              data: {
                repositories: [],
                currentRepository: null,
                isMultiRepo: false
              }
            }
          })
        case '/api/repository/current':
          return Promise.resolve({
            data: { data: { repository: null } }
          })
        default:
          return Promise.resolve({ data: { data: {} } })
      }
    })
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('should show loading screen initially', async () => {
    render(
      <TestWrapper>
        <Welcome />
      </TestWrapper>
    )

    expect(screen.getByText(/Scanning for local Frigg repositories/)).toBeInTheDocument()
  })

  it('should show repository selection even for single repository', async () => {
    mockApi.get.mockImplementation((url) => {
      switch (url) {
        case '/api/project/repositories':
          return Promise.resolve({
            data: {
              data: {
                repositories: [{
                  name: 'test-app',
                  path: '/path/to/test-app',
                  framework: 'React'
                }],
                currentRepository: null,
                isMultiRepo: false
              }
            }
          })
        case '/api/repository/current':
          return Promise.resolve({
            data: { data: { repository: null } }
          })
        default:
          return Promise.resolve({ data: { data: {} } })
      }
    })

    render(
      <TestWrapper>
        <Welcome />
      </TestWrapper>
    )

    await waitFor(() => {
      expect(screen.getByText('Welcome to Frigg')).toBeInTheDocument()
    }, { timeout: 5000 })

    expect(screen.getByText('Choose Your Project')).toBeInTheDocument()
    expect(screen.getByText('Select a Frigg Project')).toBeInTheDocument()
    
    expect(mockNavigate).not.toHaveBeenCalledWith('/dashboard')
  })

  it('should show repository selection when multiple repositories are found', async () => {
    const mockRepositories = [
      {
        name: 'frigg-app-1',
        path: '/path/to/app1',
        framework: 'React',
        version: '1.0.0'
      },
      {
        name: 'frigg-app-2', 
        path: '/path/to/app2',
        framework: 'Vue',
        version: '2.0.0'
      },
      {
        name: 'frigg-app-3',
        path: '/path/to/app3',
        framework: 'Angular',
        version: '1.5.0'
      }
    ]

    mockApi.get.mockImplementation((url) => {
      switch (url) {
        case '/api/project/repositories':
          return Promise.resolve({
            data: {
              data: {
                repositories: mockRepositories,
                currentRepository: {
                  name: 'Multiple Repositories Available',
                  isMultiRepo: true,
                  availableRepos: mockRepositories
                },
                isMultiRepo: true
              }
            }
          })
        case '/api/repository/current':
          return Promise.resolve({
            data: { 
              data: { 
                repository: {
                  name: 'Multiple Repositories Available',
                  isMultiRepo: true,
                  availableRepos: mockRepositories
                }
              }
            }
          })
        default:
          return Promise.resolve({ data: { data: {} } })
      }
    })

    render(
      <TestWrapper>
        <Welcome />
      </TestWrapper>
    )

    await waitFor(() => {
      expect(screen.getByText('Welcome to Frigg Management UI')).toBeInTheDocument()
    }, { timeout: 3000 })

    expect(screen.getByText('Select Your Frigg Application')).toBeInTheDocument()
    
    expect(screen.getByText('frigg-app-1')).toBeInTheDocument()
    expect(screen.getByText('frigg-app-2')).toBeInTheDocument()
    expect(screen.getByText('frigg-app-3')).toBeInTheDocument()
    
    expect(screen.getByText('/path/to/app1')).toBeInTheDocument()
    expect(screen.getByText('/path/to/app2')).toBeInTheDocument() 
    expect(screen.getByText('/path/to/app3')).toBeInTheDocument()

    expect(mockNavigate).not.toHaveBeenCalledWith('/dashboard')
  })

  it('should handle repository selection via dropdown and launch button', async () => {
    const mockRepositories = [
      {
        name: 'frigg-app-1',
        path: '/path/to/app1',
        framework: 'React'
      },
      {
        name: 'frigg-app-2',
        path: '/path/to/app2', 
        framework: 'Vue'
      }
    ]

    mockApi.get.mockImplementation((url) => {
      switch (url) {
        case '/api/project/repositories':
          return Promise.resolve({
            data: {
              data: {
                repositories: mockRepositories,
                currentRepository: null,
                isMultiRepo: false
              }
            }
          })
        case '/api/repository/current':
          return Promise.resolve({
            data: { data: { repository: null } }
          })
        default:
          return Promise.resolve({ data: { data: {} } })
      }
    })

    mockApi.post.mockImplementation((url) => {
      if (url === '/api/project/switch-repository') {
        return Promise.resolve({
          data: {
            data: {
              repository: {
                name: 'frigg-app-1',
                path: '/path/to/app1'
              }
            }
          }
        })
      }
      return Promise.resolve({ data: { data: {} } })
    })

    render(
      <TestWrapper>
        <Welcome />
      </TestWrapper>
    )

    await waitFor(() => {
      expect(screen.getByText('Choose Your Project')).toBeInTheDocument()
    })

    const dropdown = screen.getByText('Select a Frigg Project')
    fireEvent.click(dropdown)

    await waitFor(() => {
      expect(screen.getByText('frigg-app-1')).toBeInTheDocument()
    })

    const repoOption = screen.getByText('frigg-app-1')
    fireEvent.click(repoOption)

    await waitFor(() => {
      expect(screen.getByText('Launch Project')).toBeInTheDocument()
    })

    const launchButton = screen.getByText('Launch Project')
    fireEvent.click(launchButton)

    await waitFor(() => {
      expect(mockApi.post).toHaveBeenCalledWith('/api/project/switch-repository', {
        repositoryPath: '/path/to/app1'
      })
    })

    await waitFor(() => {
      expect(mockNavigate).toHaveBeenCalledWith('/dashboard')
    }, { timeout: 2000 })
  })

  it('should show create new app option when no repositories found', async () => {
    mockApi.get.mockImplementation((url) => {
      switch (url) {
        case '/api/project/repositories':
          return Promise.resolve({
            data: {
              data: {
                repositories: [],
                currentRepository: null,
                isMultiRepo: false
              }
            }
          })
        case '/api/repository/current':
          return Promise.resolve({
            data: { data: { repository: null } }
          })
        default:
          return Promise.resolve({ data: { data: {} } })
      }
    })

    render(
      <TestWrapper>
        <Welcome />
      </TestWrapper>
    )

    await waitFor(() => {
      expect(screen.getByText('Welcome to Frigg')).toBeInTheDocument()
    })

    expect(screen.getByText('No Frigg Projects Found')).toBeInTheDocument()
    
    expect(screen.getByText('Create Your First Frigg Application')).toBeInTheDocument()
  })

  it('should show loading steps with proper timing', async () => {
    render(
      <TestWrapper>
        <Welcome />
      </TestWrapper>
    )

    expect(screen.getByText('Scanning for local Frigg repositories...')).toBeInTheDocument()

    await waitFor(() => {
      expect(screen.getByText('Checking installed integrations...')).toBeInTheDocument()
    }, { timeout: 1000 })

    await waitFor(() => {
      expect(screen.getByText('Pinging npm for up-to-date API modules...')).toBeInTheDocument()
    }, { timeout: 2000 })
  })
})