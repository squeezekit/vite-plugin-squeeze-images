import photo from '../photo.jpg'

export default function Home() {
  return (
    <main>
      <img src={photo} alt="Imported" />
      <img src="/public.jpg" alt="From public" />
    </main>
  )
}
