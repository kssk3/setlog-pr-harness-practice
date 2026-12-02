import Setlog from '../setlog'

export default async function Page({ params }: { params: Promise<{ path?: string[] }> }) {
  const { path = [] } = await params
  return <Setlog path={path} />
}
